import test from 'node:test'
import assert from 'node:assert/strict'
import {join} from 'node:path'
import {randomUUID} from 'node:crypto'
import {mkdtempSync,mkdirSync,readFileSync,writeFileSync,readdirSync,rmSync} from 'node:fs'
import {sha} from '../../src/common.js'
import {Runtime} from '../../src/desk/runtime.js'
import {LocalSession} from '../../src/providers/local.js'
import {viewBatch,handle} from '../../src/desk/views.js'

function fixture(t,reply) {
  const base=mkdtempSync('/private/tmp/uniai-autonomy-')
  const path=join(base,'临时网页')
  mkdirSync(path,{mode:0o700})
  const client=reply?'standin':'local'
  const config={root:join(base,'runtime'),practice:join(base,'practice'),archive:true,
    catalog:()=>[{id:client,available:true}],
    open(id,root,old) {
      assert.equal(id,client)
      if (!reply) return new LocalSession(old,0)
      return {id:old?.id??randomUUID(),model:'offline',canSteer:()=>false,close(){},
        async ask(_input,{step,data}) {
          const text=JSON.stringify(reply(step,data))
          return {text,tokens:null,cached:null}
        }}
    }}
  const rt=new Runtime(config)
  t.after(async()=>{await rt.close();rmSync(base,{recursive:true,force:true})})
  const cmd=(op,args={})=>rt.command({key:randomUUID(),op,...args})
  const {thread}=cmd('open',{path,client})
  const send=async text=>rt.wait(cmd('send',{thread,client,text}).batch)
  const decide=async(b,op)=>{
    const args={thread,batch:b.id,revision:b.proposal.revision}
    cmd(op,args)
    const done=await rt.wait(b.id)
    if (op==='reject') return done
    assert.equal(done.state,'done',done.error)
    assert.equal(rt.archive.flush().available,true)
    for (const f of b.proposal.files) {
      const exported=await handle(rt,{op:'output-text',...args,name:f.name})
      assert.equal(exported.text,readFileSync(join(path,f.name),'utf8'))
    }
    const folder=rt.archive.location({thread,batch:b.id})
    const main=readFileSync(join(folder,readdirSync(folder).find(n=>n.endsWith(sha(b.id).slice(0,12)+' · 对话原文.txt'))),'utf8')
    assert.match(main,/管家亲自开发/)
    assert.match(main,/T05 已写入并核验/)
    if (!b.reviewer) {
      assert.match(main,/未请求独立 AI 审查/)
      assert.doesNotMatch(main,/T04/)
    }
    const view=viewBatch(rt,done)
    t.diagnostic(JSON.stringify({ms:done.ended-b.created,pendingMs:b.readyAt-b.created,roles:view.roles.map(r=>({
      id:r.id,calls:r.calls,tokens:r.tokens,ms:r.ms,discarded:!!r.retired})),version:b.proposal.number}))
    return done
  }
  return {path,send,decide}
}

function verify(b) {
  assert.equal(b.state,'approval',b.error)
  assert.ok(b.proposal.checks.every(c=>c.ok && c.via==='Codex · command/exec' &&
    c.items.some(i=>i.kind==='manifest' && i.ok)))
}

test('真实 Mac 沙箱 · 零助手改标题，经实际命令与构建检查，拒批保持原样',async t=>{
  const {path,send,decide}=fixture(t)
  const original='<!doctype html><title>旧标题</title><body><h1>旧标题</h1><p>留着</p></body>\n'
  const file=join(path,'index.html')
  writeFileSync(file,original)
  const rejected=await send('把标题改为「放弃」')
  verify(rejected)
  assert.equal((await decide(rejected,'reject')).state,'rejected')
  const b=await send('把标题改为「晚风」')
  verify(b)
  assert.equal(readFileSync(file,'utf8'),original)
  assert.equal(b.tasks.length,0)
  assert.equal(b.reviewer,null)
  assert.equal(b.proposal.files[0].actor,'manager')
  await decide(b,'approve')
  assert.equal(readFileSync(file,'utf8'),original.replaceAll('旧标题','晚风'))
  assert.deepEqual(readdirSync(path),['index.html'])
})

test('真实 Mac 沙箱 · 管家自写网页、助手失败换人、两轮验收后统一提交',async t=>{
  let turn=0
  const work=fields=>({action:'work',summary:'网页协作',...fields})
  const {path,send,decide}=fixture(t,(step,data)=>{
    if (step==='manager') return work({files:[{path:'index.html',text:'<!doctype html><link rel="stylesheet" href="main.css"><body><h1>海边</h1></body>\n'}],
      tasks:[{id:'initial',kind:'read',role:'配色建议',brief:'核对主题'}]})
    if (step==='read') throw new Error('模拟可选助手不可用')
    if (step==='decide') {
      if (++turn===1) return work({discard:['initial'],tasks:[{id:'css',kind:'write',role:'样式',brief:'海蓝色'}]})
      if (turn===2 || turn===4) return work({check:true,review:true})
      if (turn===3) return work({retry:[{id:'css',brief:'改成深蓝'}]})
      return work({submit:true})
    }
    if (step==='write') return {summary:'主题样式',files:[{path:'main.css',text:data.attempt===1?'body{color:red}\n':'body{color:navy}\n'}]}
    if (step==='review') return data.attempt===1?{verdict:'return',summary:'应为深蓝',authors:['css']}:{verdict:'pass',summary:'配色符合'}
    if (step==='close') return {answer:'已写入并核验',receipt:data.delivery.receipt}
    throw new Error('unexpected '+step)
  })
  const b=await send('做海边网页并独立审查')
  verify(b)
  assert.equal(b.retiredTasks[0].status,'failed')
  assert.deepEqual(b.reviews.map(r=>r.verdict),['return','pass'])
  assert.deepEqual(readdirSync(path),[])
  await decide(b,'approve')
  assert.deepEqual(readdirSync(path).sort(),['index.html','main.css'])
  assert.equal(readFileSync(join(path,'main.css'),'utf8'),'body{color:navy}\n')
})

test('真实 Mac 沙箱 · 未改文件时主动运行限定的 JavaScript 语法检查，看到错误并在副本修复',async t=>{
  const {path,send,decide}=fixture(t,(step,data)=>{
    if (step==='manager') return {action:'work',summary:'主动检查脚本',check:['main.js']}
    if (step==='decide') {
      assert.equal(data.observed[0].ok,false)
      assert.match(data.observed[0].detail,/SyntaxError/)
      return {action:'work',summary:'修复语法错误',files:[{path:'main.js',text:'const label = 2\n'}],check:true,submit:true}
    }
    if (step==='close') return {answer:'已核验',receipt:data.delivery.receipt}
    throw new Error('unexpected '+step)
  })
  const target=join(path,'main.js')
  writeFileSync(target,'const label = ;\n')
  const b=await send('检查脚本后修复')
  verify(b)
  assert.equal(readFileSync(target,'utf8'),'const label = ;\n')
  await decide(b,'approve')
  assert.equal(readFileSync(target,'utf8'),'const label = 2\n')
})

