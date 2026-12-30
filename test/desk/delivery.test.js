import test from 'node:test'
import assert from 'node:assert/strict'
import { statSync, writeFileSync, readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { desk } from './fixtures.js'
import { handle, viewBatch } from '../../src/desk/views.js'
import { conflictingReport } from '../../src/desk/delivery.js'

function reporting(t, report) {
  let closeCalls=0
  return desk(t,({step,data})=>{
    if (step==='manager') return { action:'plan', tasks:[{id:'dev',role:'作者',kind:'write',brief:'写入页面'}] }
    if (step==='write') return {summary:'页面候选已经准备好，等待审批',files:[{path:'index.html',text:'<h1>春潮</h1>\n'}]}
    if (step==='review') return {verdict:'pass',summary:'审查通过'}
    if (step==='close') {
      assert.equal(data.delivery.status,'written_and_verified')
      assert.equal(data.delivery.changes[0].name,'index.html')
      assert.equal(data.delivery.changes[0].action,'created')
      return ++closeCalls===1 ? report(data) : {receipt:data.delivery.receipt, answer:'已写入并核验',memory:'春潮首页已交付'}
    }
    throw new Error('不应额外调用助手')
  })
}
async function publish(d) {
  const thread=d.project()
  const b=await d.send(thread,'只准备候选，等我审批')
  assert.equal(b.state,'approval',b.error)
  const args={thread,batch:b.id,revision:b.proposal.revision}
  d.command('approve',args)
  await d.rt.wait(b.id)
  return args
}
test('与真实写入冲突的管家说法只留原文，重启后只补收尾且绝不重复修改文件',async t=>{
  const d=reporting(t,({delivery})=>({receipt:delivery.receipt,answer:'仍然等待您的审批',memory:'尚未审批写入正式工程'}))
  const args=await publish(d)
  const b=d.store.batch(args.batch)
  assert.equal(b.state,'memory-pending')
  assert.equal(d.store.publication(b.id).state,'verified')
  assert.equal(d.store.thread(args.thread).memory.length,0)
  assert.equal(viewBatch(d.rt,b).answer,'')
  assert.match(d.store.entry(b.report).output,/仍然等待/)
  assert.equal(d.store.entry(b.report).meta.visible,false)
  const path=join(d.path,'index.html')
  const before=statSync(path)
  await d.restart()
  assert.throws(()=>d.command('finish',{...args,revision:'wrong'}))
  const key=randomUUID()
  assert.deepEqual(await handle(d.rt,{op:'lookup',key}),{accepted:false})
  const result=d.command('finish',{...args,key})
  assert.deepEqual(await handle(d.rt,{op:'lookup',key}),{accepted:true,result})
  assert.deepEqual(d.command('finish',{...args,key}),{...result,replay:true})
  const done=await d.rt.wait(b.id)
  assert.equal(done.state,'done',done.error)
  assert.equal(viewBatch(d.rt,done).answer,'已写入并核验')
  assert.equal(d.store.thread(args.thread).memory[0].text,'春潮首页已交付')
  assert.equal(statSync(path).ino,before.ino)
  assert.equal(statSync(path).mtimeMs,before.mtimeMs)
  assert.equal(d.store.events(args.thread,0).filter(e=>e.kind==='authorized').length,1)
  assert.deepEqual(d.calls.map(c=>c.step),['manager','write','review','close','close'])
  assert.throws(()=>d.command('finish',args))
  await assert.rejects(handle(d.rt,{op:'lookup',key:'x'}))
})

test('收尾必须确认本版本，文件被另行修改后拒绝复用旧凭据',async t=>{
  const d=reporting(t,()=>({receipt:'error',answer:'已交付',memory:'错误版本'}))
  const args=await publish(d)
  assert.equal(d.store.batch(args.batch).state,'memory-pending')
  const file=join(d.path,'index.html')
  writeFileSync(file,'外部更新')
  assert.throws(()=>d.command('finish',args),/变动/)
  assert.equal(readFileSync(file,'utf8'),'外部更新')
  assert.equal(d.store.thread(args.thread).memory.length,0)
  assert.equal(d.calls.length,4)
})

test('平台识别审批前的错误状态，保留有依据的验证局限',()=>{
  for(const answer of ['尚未写入正式工程，等待您的审批。','未获批写入。','待用户审批','Awaiting approval','not yet written']) {
    assert.equal(conflictingReport({answer}),true,answer)
  }
  assert.equal(conflictingReport({answer:'已写入并复核，尚未进行实际浏览器渲染测试。'}),false)
})

