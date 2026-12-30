import test from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {existsSync,lstatSync,mkdirSync,readdirSync,readFileSync,realpathSync} from 'node:fs'
import {basename,dirname,isAbsolute,join,relative,sep} from 'node:path'
import {setImmediate as nextTurn} from 'node:timers/promises'
import {barrier,desk} from './fixtures.js'

// Only the desk's disposable tree is inspected. The Runtime, SQLite ledger,
// approval, verified project write and archive are real. No Finder launch.
const filename='pages/landing.txt'
const contents=tag=>'PROJECT_BODY_FIXTURE_'+tag+'\n'
const request=tag=>'请整理「'+tag+'」的登船页。'
const answer=tag=>'管家已核对「'+tag+'」的提交结果。'
const author=tag=>'作者完成「'+tag+'」的页面排版。'
const reviewer=tag=>'审查员核对了「'+tag+'」的版面。'
const fact=tag=>'当前页面批次为'+tag
const read=file=>readFileSync(file,'utf8')
const done=b=>assert.equal(b.state,'done',b.error)
const includes=(text,needle)=>assert.ok(text.includes(needle),'未找到预期的档案内容 · '+needle)

function root(d) {
  const archive=d.rt.archive
  assert.ok(archive,'临时 Runtime 必须启用访达档案')
  const expected=join(dirname(d.store.root),'UniAI 档案')
  assert.equal(archive.root,expected)
  assert.equal(dirname(d.path),dirname(archive.root))
  return expected
}

function snapshot(d) {
  const folder=root(d)
  d.rt.archive.flush()
  const files=new Map()
  if (!existsSync(folder)) return files
  assert.equal(realpathSync(folder),folder)
  function visit(dir) {
    for (const name of readdirSync(dir).sort()) {
      const full=join(dir,name)
      const stat=lstatSync(full)
      assert.ok(!stat.isSymbolicLink(),'档案不能链接到工程或其他存储目录')
      if (stat.isDirectory()) {visit(full);continue}
      assert.ok(stat.isFile() && stat.nlink===1)
      assert.match(name,/\.txt$/)
      const value=read(full)
      assert.ok(value.isWellFormed() && !value.includes('\0') && !value.includes('\uFFFD'))
      files.set(full,value)
    }
  }
  visit(folder)
  const visible=[...files].map(([file,value])=>relative(folder,file)+'\n'+value).join('\n')
  assert.doesNotMatch(visible,/PROJECT_BODY_FIXTURE_|HIDDEN_(?:DRAFT|STREAM|CHAT|PROPOSAL|CONFIG)|uniaiFixtureOnly/i)
  assert.doesNotMatch(visible,/禁用客户端工具|你是此工程唯一长期管家|你是开发助手|你是独立审查助手|当前是 T05 成功之后的收尾阶段/)
  assert.doesNotMatch(visible,/"(?:allowedClients|permission|projectMemory|nativeProof|inputVersion|files|edits)"\s*:/)
  for (const privateValue of [d.store.root,...d.calls.map(c=>c.id)])
    assert.ok(!visible.includes(privateValue),'档案包含内部路径或原生会话标识')
  return files
}

function locate(d,params,parent) {
  const dir=d.rt.archive.location(params)
  assert.ok(isAbsolute(dir) && dir.startsWith(root(d)+sep))
  assert.equal(dirname(dir),parent)
  assert.ok(lstatSync(dir).isDirectory())
  assert.equal(realpathSync(dir),dir)
  return dir
}
const directlyIn=(files,dir)=>[...files].filter(([file])=>dirname(file)===dir).map(([,text])=>text).join('\n')

function scenario(t) {
  let tag,previous,now=new Date(2031,6,14,23,31,4).getTime()
  t.mock.method(Date,'now',()=>now)
  const d=desk(t,({step,data})=>{
    if (step==='manager') return {action:'plan',tasks:[
      {id:'maker',role:'开发助手',kind:'write',brief:'准备页面',paths:[filename]}
    ],review:{role:'审查助手',brief:'核对页面'}}
    if (step==='write') {
      assert.equal(data.files.find(f=>f.path===filename).text,previous?contents(previous):null)
      return {summary:author(tag),files:[{path:filename,text:contents(tag)}],details:'HIDDEN_PROPOSAL'}
    }
    if (step==='review') return {verdict:'pass',summary:reviewer(tag)}
    if (step==='close') {
      now+=4*60000 // The closing message and the verified write have different times.
      return {answer:answer(tag),receipt:data.delivery.receipt,memory:{
        action:previous?'replace':'add',kind:'fact',topic:'页面批次',text:fact(tag),...(previous?{target:1}:{})
      }}
    }
  },{archive:true})
  root(d)
  const thread=d.project()
  async function prepare(label) {
    tag=label
    const b=await d.send(thread,request(tag))
    assert.equal(b.state,'approval',b.error)
    return {thread,batch:b.id,revision:b.proposal.revision,key:randomUUID()}
  }
  async function publish(label) {
    const args=await prepare(label)
    now+=5*60000
    const approval=d.command('approve',args)
    const b=await d.rt.wait(args.batch)
    done(b)
    assert.equal(b.memory,'updated')
    assert.deepEqual(d.command('approve',args),{...approval,replay:true})
    assert.equal(b.verified.revision,args.revision)
    assert.equal(read(join(d.path,filename)),contents(label))
    previous=tag
    return b
  }
  const nextDay=()=>{now=new Date(2031,6,15,0,2,12).getTime()}
  return {d,thread,publish,prepare,nextDay}
}

function checkDay(d,files,project,b,tag,date,time) {
  const ref={thread:b.thread,batch:b.id}
  const day=locate(d,ref,join(project,date))
  assert.match(basename(day),/.+ · \S+/)
  const text=directlyIn(files,day)
  for (const expected of [request(tag),answer(tag)]) includes(text,expected)
  const evidence=text.split('\n')
  const revision=b.verified.revision.slice(0,12)
  assert.ok(evidence.some(line=>line.includes(date+' '+time) && line.includes(revision) && /核验|验证/.test(line)),
    '写后核验时间须与本批版本对应')
  const hash=b.proposal.files.find(f=>f.name===filename).hash
  assert.ok(evidence.some(line=>line.includes(filename) && line.includes(hash.slice(0,12))),
    '相对路径须与当时核验的文件版本对应')
  const assistants=join(day,'助手')
  const writer=locate(d,{...ref,actor:b.tasks[0].id},assistants)
  const review=locate(d,{...ref,actor:b.reviewer.id},assistants)
  assert.notEqual(writer,review)
  for (const [folder,role,receipt] of [[writer,'开发助手',author(tag)],[review,'审查助手',reviewer(tag)]]) {
    assert.ok(basename(folder).startsWith(role+' · '))
    const reply=files.get(join(folder,'原文与回执.txt'))
    assert.ok(reply,'缺少助手原文与回执')
    includes(reply,receipt)
  }
  return {day,text}
}

test('两个本地日期实际批准同一文件的两次 T05，历史核验时间、版本、回执和项目记忆重启后仍可定位',async t=>{
  const {d,thread,publish,nextDay}=scenario(t)
  const one=await publish('初潮')
  const first=snapshot(d)
  const project=locate(d,{thread},root(d))
  assert.match(basename(project),/^临时工程 · \S+/)
  const memory=join(project,'项目记忆.txt')
  includes(first.get(memory),fact('初潮'))
  const original=checkDay(d,first,project,one,'初潮','2031-07-14','23:36')
  await d.restart()
  nextDay()
  const two=await publish('晚渡')
  assert.notEqual(two.verified.revision,one.verified.revision)
  const files=snapshot(d)
  assert.equal(locate(d,{thread},root(d)),project)
  const old=checkDay(d,files,project,one,'初潮','2031-07-14','23:36')
  const current=checkDay(d,files,project,two,'晚渡','2031-07-15','00:07')
  assert.equal(old.day,original.day)
  assert.notEqual(old.day,current.day)
  assert.ok(!old.text.includes(two.verified.revision.slice(0,12)))
  assert.ok(!current.text.includes(one.verified.revision.slice(0,12)))
  assert.deepEqual([...files.keys()].filter(f=>basename(f)==='项目记忆.txt'),[memory])
  includes(files.get(memory),fact('晚渡'))
  assert.deepEqual(readdirSync(d.path,{recursive:true}).sort(),['pages',filename])
  const calls=d.calls.length
  await d.restart()
  assert.deepEqual(snapshot(d),files)
  assert.deepEqual(snapshot(d),files)
  assert.equal(d.calls.length,calls)
  assert.equal(read(join(d.path,filename)),contents('晚渡'))
  assert.equal(d.store.events(thread,0).filter(e=>e.kind==='verified').length,2)
})

test('待批和拒绝写入都不会显示交付，工程内不产生候选或档案文件',async t=>{
  const {d,thread,prepare}=scenario(t)
  const args=await prepare('试排')
  const delivered=/已交付|已写入并核验|已核验写入|正式写入成功|已发布/
  assert.doesNotMatch([...snapshot(d).values()].join('\n'),delivered)
  const pending=()=>d.rt.archive.describe({thread,batch:args.batch}).delivery
  assert.equal(pending(),undefined)
  d.command('reject',args)
  assert.equal((await d.rt.wait(args.batch)).state,'rejected')
  await d.restart()
  const files=snapshot(d)
  const project=locate(d,{thread},root(d))
  const day=locate(d,{thread,batch:args.batch},join(project,'2031-07-14'))
  const text=directlyIn(files,day)
  includes(text,request('试排'))
  assert.match(text,/拒绝|未批准|未授权/)
  assert.doesNotMatch([...files.values()].join('\n'),delivered)
  assert.equal(pending(),undefined)
  assert.equal(d.store.publication(args.batch),undefined)
  assert.deepEqual(readdirSync(d.path),[])
})

test('同一批跨午夜审批，写后核验只出现在实际交付的本地日期',async t=>{
  const {d,prepare,nextDay}=scenario(t)
  const args=await prepare('午夜航线')
  nextDay()
  d.command('approve',args)
  const b=await d.rt.wait(args.batch)
  done(b)
  const files=snapshot(d)
  const project=locate(d,{thread:b.thread},root(d))
  const main=date=>[...files].filter(([name])=>dirname(dirname(name))===join(project,date)).map(([,text])=>text).join('\n')
  const early=main('2031-07-14'),late=main('2031-07-15')
  const delivery=day=>d.rt.archive.describe({thread:b.thread,batch:b.id,day}).delivery
  assert.equal(delivery('2031-07-14'),undefined)
  const current=delivery('2031-07-15')
  assert.equal(current.revision,b.verified.revision)
  assert.deepEqual(current.changes,[{name:filename,action:'created',hash:b.proposal.files[0].hash}])
  includes(early,request('午夜航线'))
  assert.doesNotMatch(early,/已写入并核验|已交付/)
  for (const item of [answer('午夜航线'),filename,'00:02',b.verified.revision.slice(0,12)]) includes(late,item)
})

test('同名项目与同一秒内的多个批次不会互相覆盖，也不能把其他项目的批次定位到当前目录',async t=>{
  t.mock.method(Date,'now',()=>new Date(2031,6,14,20,6,4).getTime())
  const d=desk(t,({data})=>'已答复'+data.request,{archive:true})
  const a=d.project()
  const path=join(dirname(d.path),'另一个父目录',basename(d.path))
  mkdirSync(path,{recursive:true})
  const b=d.command('open',{path,client:'alpha'}).thread
  const first=await d.send(a,'东岸')
  const second=await d.send(a,'北岸')
  const third=await d.send(b,'南岸')
  for (const batch of [first,second,third]) done(batch)
  const files=snapshot(d)
  const left=locate(d,{thread:a},root(d)),right=locate(d,{thread:b},root(d))
  assert.notEqual(left,right)
  const corpus=parent=>[...files].filter(([name])=>name.startsWith(parent+sep)).map(([,text])=>text).join('\n')
  const one=corpus(left),two=corpus(right)
  includes(one,'已答复东岸')
  includes(one,'已答复北岸')
  includes(two,'已答复南岸')
  assert.doesNotMatch(one,/南岸/)
  assert.doesNotMatch(two,/东岸|北岸/)
  assert.throws(()=>d.rt.archive.location({thread:a,batch:third.id}))
})

test('仅归档有工程的可见原文和已送达补话，排除草稿、流式片段、独立对话与合成凭据',async t=>{
  const gate=barrier()
  const d=desk(t,async({step,data,signal,onText})=>{
    if (step==='chat') return 'HIDDEN_CHAT_REPLY'
    if (data.request?.startsWith('password=')) return 'Bearer uniaiFixtureOnlyBearer0123456789'
    if (step==='manager') {
      onText('HIDDEN_STREAM')
      await gate.hold(signal)
      return 'HIDDEN_DRAFT'
    }
    if (step==='supplement') return '最终比较结果为深青色。'
  },{archive:true})
  root(d)
  const privateChat=await d.send(undefined,'HIDDEN_CHAT_INPUT')
  done(privateChat)
  const thread=d.project()
  // Exercise sanitization of the source used to name a new conversation.
  const synthetic=await d.send(thread,'password=uniaiFixtureOnlyPassword123')
  done(synthetic)
  assert.match(d.store.entry(synthetic.answer).output,/uniaiFixtureOnlyBearer/)
  const sent=d.command('send',{thread,client:'alpha',text:'请比较标题色。',
    model:'HIDDEN_CONFIG_MODEL',effort:'HIDDEN_CONFIG_EFFORT'})
  assert.equal(await Promise.race([gate.reached.then(()=>true),d.rt.wait(sent.batch).then(b=>b.error??false)]),true)
  const note=d.command('note',{...sent,text:'同时考虑深色背景。'})
  assert.equal(note.status,'queued')
  snapshot(d)
  gate.release()
  const b=await d.rt.wait(sent.batch)
  done(b)
  assert.equal(b.notes[0].status,'delivered')
  assert.ok(d.store.entries(sent.batch).some(e=>e.output==='HIDDEN_DRAFT'))
  const files=snapshot(d)
  const project=locate(d,{thread},root(d))
  const day=d.rt.archive.location(sent)
  assert.equal(dirname(dirname(day)),project)
  const text=directlyIn(files,day)
  for (const part of ['请比较标题色。','同时考虑深色背景。','最终比较结果为深青色。']) includes(text,part)
  assert.deepEqual(readdirSync(root(d)),[basename(project)])
  assert.throws(()=>d.rt.archive.location({thread:privateChat.thread}))
  assert.throws(()=>d.rt.archive.location({thread,batch:privateChat.id}))
  assert.throws(()=>d.rt.archive.location({...sent,actor:'不属于此批'}))
  assert.deepEqual(readdirSync(d.path),[])
})

test('助手收到排队补话时只归档有效回执，作废的草稿仍留在原始账本',async t=>{
  const gate=barrier()
  const d=desk(t,async({step,signal})=>{
    if (step==='manager') return {action:'plan',tasks:[{id:'audit',kind:'read',role:'核对员',brief:'比较两组标题'}]}
    if (step==='read') {
      await gate.hold(signal)
      return {summary:'HIDDEN_DRAFT_ASSISTANT'}
    }
    if (step==='supplement') return {summary:'第二组更清楚。',details:'标题之间的行距更大。'}
    if (step==='close') return {answer:'已核对两组标题。',memory:''}
  },{archive:true})
  const thread=d.project()
  const sent=d.command('send',{thread,client:'alpha',text:'比较两组标题。'})
  assert.equal(await Promise.race([gate.reached.then(()=>true),d.rt.wait(sent.batch).then(b=>b.error??false)]),true)
  const note=d.command('note',{...sent,actor:'audit',attempt:1,text:'也比较一下行距。'})
  assert.equal(note.status,'queued')
  gate.release()
  const b=await d.rt.wait(sent.batch)
  done(b)
  const records=d.store.entries(b.id)
  assert.ok(records.some(e=>e.actor==='audit' && e.output.includes('HIDDEN_DRAFT_ASSISTANT')))
  assert.equal(b.notes[0].status,'delivered')
  const files=snapshot(d)
  const dir=d.rt.archive.location({...sent,actor:'audit'})
  const text=directlyIn(files,dir)
  for (const item of ['也比较一下行距。','第二组更清楚。','标题之间的行距更大。']) includes(text,item)
})

test('已确认的纯数字管家答复作为正文保留，不会被当成内部 JSON 丢弃',async t=>{
  const d=desk(t,()=>'42',{archive:true})
  const b=await d.send(d.project(),'只回答数字')
  done(b)
  const files=snapshot(d)
  const day=d.rt.archive.location({thread:b.thread,batch:b.id})
  assert.match(directlyIn(files,day),/^42$/m)
})

test('同名助手并行工作，先后完成时定向补话和有效回执各自归档，重启不重复', {timeout:10000}, async t=>{
  const gates={color:barrier(),space:barrier()}
  const notes={color:'只核对蓝绿色。',space:'只核对垂直间距。'}
  const reports={color:'对比度适中。',space:'上下间隔一致。'}
  const details={color:'配色依据为调色板。',space:'尺寸依据为网格。'}
  const actors=Object.keys(gates)
  const d=desk(t,async({step,data,onText,signal})=>{
    if (step==='manager') return {action:'plan',tasks:actors.map(id=>({
      id,role:'设计顾问',kind:'read',brief:id==='color'?'比较配色':'比较间距'
    }))}
    if (step==='read') {
      onText('HIDDEN_STREAM_'+data.id)
      await gates[data.id].hold(signal)
      return {summary:reports[data.id],details:details[data.id]}
    }
    if (step==='close') return {answer:'两项核对均已完成。',memory:''}
  },{archive:true,steer:async()=>{}})
  const thread=d.project()
  const sent=d.command('send',{thread,client:'alpha',text:'请两位顾问分别校对。'})
  const both=Promise.all(actors.map(actor=>gates[actor].reached))
  assert.equal(await Promise.race([both.then(()=>true),d.rt.wait(sent.batch).then(b=>b.error??false)]),true)
  assert.deepEqual(d.store.batch(sent.batch).tasks.map(job=>job.status),['running','running'])
  for (const actor of actors) {
    const note=d.command('note',{...sent,actor,attempt:1,text:notes[actor]})
    assert.equal(note.status,'sending')
  }
  const current=snapshot(d)
  const day=d.rt.archive.location(sent)
  const file=actor=>join(locate(d,{...sent,actor},join(day,'助手')),'原文与回执.txt')
  const color=file('color'),space=file('space')
  assert.notEqual(color,space)
  for (const name of [color,space]) assert.match(current.get(name),/执行中|进行中/)

  // The second worker returns first. Force an archive flush while the other
  // worker is still in flight, before the manager can publish its conclusion.
  gates.space.release()
  await nextTurn()
  assert.deepEqual(d.store.batch(sent.batch).tasks.map(job=>job.status),['running','done'])
  const partial=snapshot(d)
  includes(partial.get(space),reports.space)
  assert.ok(!partial.get(color).includes(reports.space))
  assert.ok(!directlyIn(partial,day).includes('两项核对均已完成。'))

  gates.color.release()
  const b=await d.rt.wait(sent.batch)
  done(b)
  assert.deepEqual(b.notes.map(n=>n.status),['delivered','delivered'])
  const complete=snapshot(d)
  includes(directlyIn(complete,day),'两项核对均已完成。')
  for (const actor of actors) {
    const own=complete.get(file(actor))
    const other=actor==='color'?'space':'color'
    for (const map of [notes,reports,details]) {
      assert.equal(own.split(map[actor]).length-1,1)
      assert.ok(!own.includes(map[other]))
    }
  }
  await d.restart()
  assert.deepEqual(snapshot(d),complete)
  assert.deepEqual(readdirSync(d.path),[])
})
