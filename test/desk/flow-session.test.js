import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { handle, viewBatch } from '../../src/desk/views.js'
import { desk, barrier } from './fixtures.js'

test('独立对话仅在首条消息受理后保存，发送中与重启后重试均只执行一次', async t => {
  const gate = barrier()
  const d = desk(t, async ({ signal, onText }) => {
    onText('已收到')
    await gate.hold(signal)
    return '已收到这条消息'
  })
  const request = { key:randomUUID(), client:'alpha', text:'独立对话' }
  assert.throws(() => d.command('send',{ ...request, text:' ' }))
  assert.throws(() => d.command('send',{ ...request, client:'unavailable' }))
  assert.equal(d.store.threads().length,0)
  const accepted = d.command('send',request)
  const {thread,batch} = accepted
  await gate.reached
  assert.equal(d.store.threads().length,1)
  assert.equal(d.calls[0].step,'chat')
  assert.equal(d.calls[0].data.listing,undefined)
  assert.deepEqual(d.command('send',request),{ ...accepted, replay:true })
  assert.throws(() => d.command('send',{ ...request,text:'同编号另一条消息' }))
  assert.throws(() => d.command('send',{thread,text:'已有进行中的消息',client:'alpha'}))
  const active = d.store.entries(batch)
  assert.equal(active.filter(e => e.kind === 'user').length,1)
  assert.equal(active.at(-1).meta.state,'streaming')
  const cursor = d.store.cursor()
  gate.release()
  const result = await d.rt.wait(batch)
  assert.equal(result.state,'done',result.error)
  assert.equal(viewBatch(d.rt,result).answer,'已收到这条消息')
  assert.equal(d.store.entries(batch).length,2)
  const events = d.store.events(thread,cursor)
  assert.ok(events.some(e => e.kind === 'done'))
  assert.ok(events.every((e,i) => e.seq > (events[i-1]?.seq ?? cursor)))
  await d.restart()
  assert.deepEqual(d.command('send',request),{ ...accepted, replay:true })
  assert.deepEqual(d.store.events(thread,cursor),events)
  assert.equal(d.calls.length,1)
})

test('同一工程跨重启保持管家，原生续聊，跨客户端交接，切回只补缺口', async t => {
  const d = desk(t, ({data}) => ({answer:'答复' + data.request,memory:'事实' + data.request}))
  const thread = d.project()
  const manager = d.store.thread(thread).manager
  await d.send(thread,'甲')
  await d.restart()
  assert.equal(d.project('beta'),thread)
  assert.equal(d.store.thread(thread).manager,manager)
  await d.send(thread,'乙')
  await d.send(thread,'丙','beta')
  await d.send(thread,'丁')
  const [a,aa,b,back] = d.calls
  assert.equal(a.id,aa.id)
  assert.equal(aa.data.handoff,undefined)
  assert.notEqual(a.id,b.id)
  assert.equal(b.data.handoff.type,'项目交接')
  assert.deepEqual(b.data.handoff.history.map(e => e.text),['甲','答复甲','乙','答复乙'])
  assert.doesNotMatch(b.input,/事实甲|事实乙/)
  assert.equal(back.id,a.id)
  assert.equal(back.data.handoff.type,'补充缺口')
  assert.deepEqual(back.data.handoff.history.map(e => e.text),['丙','答复丙'])
  assert.doesNotMatch(back.input,/事实丙/)
  assert.equal(d.store.thread(thread).manager,manager)
  assert.equal(d.store.thread(thread).memory.length,4)
})

test('切换后在取材阶段断线，原活动客户端及会话可继续使用', async t => {
  const d = desk(t, ({step,client}) => {
    if (client === 'alpha') return '原会话正常'
    if (step === 'manager') return {action:'inspect', files:['a.txt']}
    throw new Error('模拟取材后断线')
  })
  writeFileSync(join(d.path,'a.txt'),'资料')
  const thread = d.project()
  await d.send(thread,'原始请求')
  const previous = d.store.session(thread,'manager','alpha')
  const cursor = d.store.cursor()
  const failure = await d.send(thread,'新请求','beta')
  assert.equal(failure.state,'blocked')
  assert.match(failure.error,/模拟取材后断线/)
  assert.equal(d.calls.at(-1).data.files[0].text,'资料')
  assert.equal(d.store.thread(thread).client,'alpha')
  assert.deepEqual(d.store.session(thread,'manager','alpha'),previous)
  assert.ok(!d.store.events(thread,cursor).some(e => e.kind === 'switch'))
  await d.restart()
  assert.equal((await d.send(thread,'继续')).state,'done')
  assert.equal(d.calls.at(-1).id,previous.id)
})

test('取材按当前工程限定原文、搜索和记忆，拒绝其他对话编号', async t => {
  let record
  const d = desk(t, ({step,data}) => {
    if (step === 'chat') return '另一个对话的私人内容'
    if (data.request === '记住') return {answer:'工程代号青山', memory:'采用青山'}
    if (step === 'manager') return {action:'inspect', memory:true, record, search:'青山'}
    return '取材完成'
  })
  const thread = d.project()
  const setup = await d.send(thread,'记住')
  const other = await d.send(undefined,'青山')
  record = setup.answer
  assert.equal((await d.send(thread,'回忆')).state,'done')
  const {data} = d.calls.at(-1)
  assert.equal(data.memory[0].text,'采用青山')
  assert.match(data.record.text,/工程代号青山/)
  assert.deepEqual(data.history.map(e => e.batch),[setup.id])
  record = other.answer
  await assert.rejects(handle(d.rt,{op:'record',thread,id:record}))
  const forbidden = await d.send(thread,'读取其他对话')
  assert.equal(forbidden.state,'blocked')
  assert.equal(d.calls.at(-1).step,'manager')
})

test('Runtime 从调用中的数据库快照重启，保留原文并标记中断，不自动重放', async t => {
  const gate = barrier()
  const d = desk(t,async ({step,signal,onText}) => {
    if (step === 'manager') return {
      action:'plan', tasks:[{id:'check',role:'核对',kind:'read',brief:'核对项目'}]
    }
    onText('正在核对')
    await gate.hold(signal)
    return {summary:'不应自动执行'}
  })
  const thread = d.project()
  const request = {key:randomUUID(),thread,client:'alpha',text:'请核对项目'}
  const accepted = d.command('send',request)
  await gate.reached
  const prior = d.store.entries(accepted.batch,'check')[0]
  assert.equal(prior.meta.state,'streaming')
  await d.restartFromSnapshot()
  const b = d.store.batch(accepted.batch)
  assert.equal(b.state,'interrupted')
  assert.equal(b.tasks[0].status,'interrupted')
  const recovered = d.store.entry(prior.id)
  assert.equal(recovered.meta.state,'interrupted')
  assert.equal(recovered.output,prior.output)
  assert.deepEqual(d.command('send',request),{ ...accepted,replay:true })
  assert.deepEqual(d.calls.map(c => c.step),['manager','read'])
})

test('断线超过一页的事件按返回游标补齐，不重不漏', async t => {
  const d = desk(t)
  const thread = d.project()
  let after = d.store.cursor()
  const expected = d.store.lock(() =>
    Array.from({ length:507 },(_,n) => d.store.event(thread,null,'delta',{n})))
  const observed = []
  for (let page = 0; page < 10; page++) {
    const state = await handle(d.rt,{op:'state',thread,after})
    if (state.unchanged) break
    assert.ok(state.cursor > after)
    observed.push(...state.events.map(e => e.seq))
    after = state.cursor
  }
  assert.equal(observed.length,expected.length)
  assert.deepEqual(observed,expected)
})
