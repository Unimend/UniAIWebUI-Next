import test from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {desk} from './fixtures.js'
import {viewBatch} from '../../src/desk/views.js'

async function occupied(t) {
  const d=desk(t,({data})=>data.request+'，已收到')
  const clients=()=>[{id:'codex',available:true},{id:'alpha',available:true}]
  d.rt.catalog=clients
  const thread=d.project('codex')
  await d.send(thread,'原文','codex')
  const old=d.store.session(thread,'manager','codex')
  await d.restart()
  d.rt.catalog=clients
  const native=d.rt.broker.open
  d.rt.broker.open=async (client,root,previous)=>{
    assert.equal(previous.id,old.id)
    throw Object.assign(new Error('原会话仍被占用'),{busyThread:old.id})
  }
  const blocked=await d.send(thread,'只发一次','codex')
  assert.equal(blocked.state,'blocked')
  assert.equal(viewBatch(d.rt,blocked).retryResume,true)
  assert.deepEqual(d.store.session(thread,'manager','codex'),old)
  assert.equal(d.store.entries(blocked.id).length,1)
  d.rt.broker.open=native
  return {d,blocked,thread,old,native,body:{thread,batch:blocked.id,key:randomUUID()},clients}
}

test('占用时不自动发送。重启后用户明确重试只恢复同一线程，重放不会再消费',async t=>{
  const {d,body,old,clients}=await occupied(t)
  await d.restart()
  d.rt.catalog=clients
  assert.equal(d.calls.length,1)
  const first=d.command('retry-resume',body)
  assert.deepEqual(d.command('retry-resume',body),{...first,replay:true})
  const done=await d.rt.wait(body.batch)
  assert.equal(done.state,'done',done.error)
  assert.deepEqual(d.calls.map(c=>c.id),[old.id,old.id])
  assert.equal(d.store.entries(body.batch).length,2)
  assert.equal(viewBatch(d.rt,done).answer,'只发一次，已收到')
  assert.equal(viewBatch(d.rt,done).retryResume,false)
  assert.throws(()=>d.command('retry-resume',{...body,key:randomUUID()}))
})

test('原生线程被意外替换时不发出用户消息',async t=>{
  const {d,body,native,old}=await occupied(t)
  d.rt.broker.open=(c,r)=>native(c,r,undefined)
  d.command('retry-resume',body)
  const outcome=await d.rt.wait(body.batch)
  assert.equal(outcome.state,'blocked')
  assert.match(outcome.error,/编号不符/)
  assert.equal(d.calls.length,1)
  assert.deepEqual(d.store.session(body.thread,'manager','codex'),old)
})

for (const [reason,change] of [
  ['原文变化',({d,blocked})=>d.store.exec("UPDATE original SET input='已编辑' WHERE id=?",blocked.user)],
  ['已发起轮次',({d,blocked})=>d.store.add(blocked,'manager','turn','测试')],
  ['权限变化',({d,thread})=>d.command('permission',{thread,permission:'read',collaborators:[]})],
  ['其他新消息',({d,thread})=>d.send(thread,'已继续','alpha')],
  ['失效会话',({d,thread})=>d.store.bind(thread,'manager','codex',{id:'changed',cursor:1})]
]) test('拒绝重发占用消息 · '+reason,async t=>{
  const sample=await occupied(t)
  await change(sample)
  const count=sample.d.calls.length
  assert.throws(()=>sample.d.command('retry-resume',sample.body))
  assert.equal(sample.d.calls.length,count)
})


test('Codex 独立续聊直接传入用户原句，JSON 示例回复保持完整，切换后只补一次上下文',async t=>{
  const raw='{"answer":"示例值","memory":"示例字段","other":17}'
  const d=desk(t,({client})=>client==='codex'?raw:'其他客户端')
  d.rt.catalog=()=>[{id:'codex',available:true},{id:'alpha',available:true}]
  const start=await d.send(null,'给我一个 JSON 示例','codex')
  const {thread}=start
  assert.equal(d.store.entry(start.answer).input,'给我一个 JSON 示例')
  assert.equal(viewBatch(d.rt,start).answer,raw)
  assert.equal(d.store.thread(thread).memory.length,0)
  const next=await d.send(thread,'再发一份','codex')
  assert.equal(d.store.entry(next.answer).input,'再发一份')
  await d.send(thread,'需要跨客户端','alpha')
  assert.equal(d.calls.at(-1).data.handoff.history.at(-1).text,raw)
  const back=await d.send(thread,'回到旧会话','codex')
  assert.ok(d.store.entry(back.answer).input.includes('其他客户端'))
  assert.equal(d.store.entry(back.answer).meta.session,d.store.entry(start.answer).meta.session)
  const plain=await d.send(thread,'本轮继续','codex')
  assert.equal(d.store.entry(plain.answer).input,'本轮继续')
})
