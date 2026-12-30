import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdirSync,mkdtempSync,readFileSync,readdirSync,rmSync,statSync} from 'node:fs'
import {dirname,join} from 'node:path'
import {sha} from '../../src/common.js'
import {Runtime} from '../../src/desk/runtime.js'
import {LocalSession} from '../../src/providers/local.js'
import {uuid} from '../../src/desk/ledger.js'
import {handle} from '../../src/desk/views.js'
import {localStamp} from '../../src/desk/finder-render.js'

const keep=process.argv.length===3 && process.argv[2]==='--keep-sample'
const list=dir=>readdirSync(dir,{recursive:true}).filter(path=>path.endsWith('.txt')).sort()
const text=file=>readFileSync(file,'utf8')

test('内置 CLI 实做两版网页 · 两个模拟本地日期，一位管家、一份记忆、各自可查的核验版本',async t=>{
  const base=mkdtempSync('/private/tmp/uniai-finder-')
  const path=join(base,'山海小站')
  mkdirSync(path,{mode:0o700})
  const config={root:join(base,'runtime'),practice:join(base,'practice'),archive:true,
    open(id,root,prior) {assert.equal(id,'local');return new LocalSession(prior,0)}}
  // Only this single test process uses a simulated calendar. CLI processes
  // have their own clock and run genuine sandbox, read, patch and exec steps.
  const real=Date.now,start=real(),today=new Date(start),yesterday=new Date(start)
  today.setHours(10,32,0,0)
  yesterday.setDate(today.getDate()-1)
  yesterday.setHours(15,10,0,0)
  let stamp=yesterday.valueOf()
  t.mock.method(Date,'now',()=>stamp+(real()-start))
  let rt=new Runtime(config)
  t.after(async()=>{
    await rt.close()
    if (!keep) rmSync(base,{recursive:true,force:true})
  })
  const command=(op,args={})=>rt.command({key:uuid(),op,...args})
  const {thread}=command('open',{path,client:'local'})
  const manager=rt.store.thread(thread).manager
  const send=async text=>{
    const tx={key:uuid(),thread,client:'local',text}
    const result=command('send',tx)
    assert.equal(command('send',tx).replay,true)
    return rt.wait(result.batch)
  }
  const file=join(path,'index.html')
  const publish=async prompt=>{
    const pending=await send(prompt)
    assert.equal(pending.state,'approval',pending.error)
    assert.equal(pending.reviews.length,1)
    assert.equal(pending.reviews[0].revision,pending.proposal.revision)
    assert.equal(pending.reviews[0].verdict,'pass')
    assert.equal(pending.proposal.checks[0].via,'Codex · command/exec')
    const args={thread,batch:pending.id,key:uuid(),revision:pending.proposal.revision}
    command('approve',args)
    const b=await rt.wait(pending.id)
    assert.equal(b.state,'done',b.error)
    assert.equal(b.verified.revision,args.revision)
    assert.equal(b.proposal.files[0].hash,sha(text(file)))
    const before=statSync(file).ino
    assert.equal(command('approve',args).replay,true)
    assert.equal(statSync(file).ino,before)
    assert.equal(rt.archive.flush().available,true)
    const stored=await handle(rt,{op:'output-text',name:'index.html',thread,batch:b.id,revision:args.revision})
    assert.equal(stored.text,text(file))
    return b
  }
  const first=await publish('创建一个名为「山海之间」的网页')
  const firstText=text(file)
  assert.match(firstText,/<h1>山海之间<\/h1>/)
  assert.equal((await send('给出一个配色方案')).state,'done')
  const agreed=await send('以后统一按这个方案做')
  assert.equal(agreed.memory,'updated',agreed.error)
  assert.equal(agreed.state,'done')
  const project=rt.archive.location({thread})
  const memory=join(project,'项目记忆.txt')
  assert.match(text(memory),/深绿色/)
  const firstView=rt.archive.location({thread,batch:first.id})
  const old=list(firstView).map(name=>[name,sha(text(join(firstView,name)))])
  assert.equal(old.length,6)
  await rt.close()
  stamp=today.valueOf()
  rt=new Runtime(config)
  assert.equal(command('open',{path,client:'local'}).thread,thread)
  assert.equal(rt.store.thread(thread).manager,manager)
  const next=await publish('把标题改为「听潮小站」，请独立审查')
  const secondText=text(file)
  assert.equal(secondText,firstText.replaceAll('山海之间','听潮小站'))
  const last=rt.archive.location({thread,batch:next.id})
  assert.equal(dirname(firstView),join(project,localStamp(yesterday.valueOf()).slice(0,10)))
  assert.equal(dirname(last),join(project,localStamp(today.valueOf()).slice(0,10)))
  assert.equal(rt.archive.location({thread}),project)
  assert.deepEqual(list(firstView).map(name=>[name,sha(text(join(firstView,name)))]),old)
  assert.deepEqual(readdirSync(path),['index.html'])
  assert.deepEqual(list(project).filter(name=>name.endsWith('项目记忆.txt')),['项目记忆.txt'])
  assert.match(text(memory),/深绿色/)
  assert.match(text(memory),/听潮小站/)
  const [active,retired]=text(memory).split('历史版本')
  assert.doesNotMatch(active,/山海之间/)
  assert.match(retired,/山海之间/)
  assert.match(active,/听潮小站/)
  assert.match(active,/深绿色/)
  const listAll=list(project)
  assert.ok(listAll.every(name=>!name.includes('work/') && !name.includes('outputs/')))
  for (const [folder,b] of [[firstView,first],[last,next]]) {
    const plain=list(folder).map(name=>text(join(folder,name))).join('\n')
    assert.ok(plain.includes(b.verified.revision))
    assert.match(plain,/T05 已写入并核验/)
    const info=rt.archive.describe({thread,batch:b.id})
    assert.equal(info.delivery.revision,b.verified.revision)
    assert.equal(info.delivery.changes[0].name,'index.html')
    assert.ok(!('text' in info.delivery.changes[0]))
    const main=readdirSync(folder).filter(f=>f.endsWith('.txt')).map(f=>text(join(folder,f))).join('\n')
    assert.match(main,/T04 质量审查 · 通过/)
    assert.match(main,/程序检查.*Codex · command\/exec/)
    assert.doesNotMatch(plain,/<!doctype|<h1>|linear-gradient|--codex-run-as-apply-patch|OPENAI_API_KEY/i)
    for (const job of [...b.tasks,b.reviewer]) {
      const dir=rt.archive.location({thread,batch:b.id,actor:job.id})
      assert.equal(dirname(dir),join(folder,'助手'))
      assert.ok(text(join(dir,'原文与回执.txt')).includes(job.receipt))
    }
  }
  assert.notEqual(first.verified.revision,next.verified.revision)
  const original=await handle(rt,{op:'output-text',name:'index.html',thread,batch:first.id,revision:first.verified.revision})
  assert.equal(original.text,firstText)
  assert.equal(rt.store.events(thread,0).filter(e=>e.kind==='verified').length,2)
  assert.equal(rt.store.batches(thread).length,4)
  if (keep) console.log(JSON.stringify({project,file,firstView,last,memory,
    revisions:[first.verified.revision,next.verified.revision],count:listAll.length}))
})
