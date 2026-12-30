import test from 'node:test'
import assert from 'node:assert/strict'
import { desk, barrier } from './fixtures.js'
import { viewBatch } from '../../src/desk/views.js'
import { handoffReceipt } from '../../src/desk/handoff.js'

const history = call => call.data.handoff?.history.map(e => e.text) ?? []

test('即时补话只交给原生管家一次，重启不重放，切换客户端时置于答复之前', async t => {
  const gate = barrier()
  const d = desk(t, async ({signal,data}) => {
    if (data.request === '最初请求') await gate.hold(signal)
    return {answer:'回复' + data.request,memory:'事实' + data.request}
  },{steer:async () => {}})
  const thread = d.project()
  const cmd = d.command('send',{thread,client:'alpha',text:'最初请求'})
  await gate.reached
  const n = d.command('note',{...cmd,actor:'manager',text:'仅此一次'})
  gate.release()
  const b = await d.rt.wait(cmd.batch)
  assert.equal(b.state,'done',b.error)
  assert.ok(n.note > b.answer)
  assert.equal(d.steers.length,1)
  assert.equal(viewBatch(d.rt,b).notes[0].text,'仅此一次')
  await d.restart()
  await d.send(thread,'第二轮')
  assert.equal(d.calls.at(-1).data.handoff,undefined)
  await d.send(thread,'切换','beta')
  const pass = d.calls.at(-1)
  assert.deepEqual(history(pass),['最初请求','仅此一次','回复最初请求','第二轮','回复第二轮'])
  assert.equal(pass.data.handoff.facts,undefined)
  assert.doesNotMatch(pass.input,/事实最初请求|事实第二轮/)
  await d.send(thread,'切回')
  assert.deepEqual(history(d.calls.at(-1)),['切换','回复切换'])
  assert.equal(b.notes[0].call,b.answer)
})

test('排队后替换的草稿只存原文，补充和最终答复按序交接', async t => {
  const gate = barrier()
  const d = desk(t,async ({signal,step,client}) => {
    if (client === 'beta') return '收到'
    if (step === 'supplement') return '已按条件修改'
    await gate.hold(signal)
    return '旧版草稿'
  })
  const thread = d.project()
  const cmd = d.command('send',{thread,client:'alpha',text:'请回答'})
  await gate.reached
  d.command('note',{...cmd,text:'补充条件'})
  gate.release()
  const b = await d.rt.wait(cmd.batch)
  assert.equal(b.state,'done',b.error)
  const draft = d.store.entries(cmd.batch).find(r => r.output === '旧版草稿')
  assert.ok(draft)
  await d.send(thread,'下一轮','beta')
  assert.deepEqual(history(d.calls.at(-1)),['请回答','补充条件','已按条件修改'])
  assert.equal(draft.meta.visible,false)
  assert.equal(b.notes[0].call,b.answer)
  assert.ok(d.store.search(thread,'旧版草稿').some(r => r.id === draft.id))
})

test('失败的切换不污染原客户端，旧版确认事实不被无效方案挤出', async t => {
  const d = desk(t,({data}) => {
    if (data.request.startsWith('错误请求')) return {action:'plan',summary:'无效方案',tasks:[]}
    return {answer:'保留答复',memory:'确认过的约定'}
  })
  const thread = d.project()
  await d.send(thread,'上次问题')
  const previous = d.store.session(thread,'manager','alpha')
  for (let i=0; i<10; i++) {
    const failed = await d.send(thread,'错误请求' + i,'beta')
    assert.equal(failed.state,'blocked')
    assert.equal(d.store.thread(thread).client,'alpha')
    assert.equal(d.store.session(thread,'manager','beta'),undefined)
  }
  const rejected = d.calls.at(-1).id
  await d.send(thread,'再试','beta')
  assert.deepEqual(history(d.calls.at(-1)),['上次问题','保留答复'])
  assert.doesNotMatch(d.calls.at(-1).input,/确认过的约定/)
  assert.ok(d.store.thread(thread).memory.some(m=>m.text==='确认过的约定'))
  assert.notEqual(d.calls.at(-1).id,rejected)
  assert.ok(d.store.search(thread,'无效方案').length)
  const invalid = d.store.entries(d.store.batches(thread).at(-2).id).at(-1)
  assert.equal(invalid.meta.visible,false)
  await d.send(thread,'继续')
  assert.equal(d.calls.at(-1).id,previous.id)
  assert.deepEqual(history(d.calls.at(-1)),['再试','保留答复'])
})

test('取消、未送达和回执不明的要求均能在批次查看，不自动交接成新要求', async t => {
  for (const uncertain of [true,false]) {
    const gate = barrier()
    const d = desk(t,async ({signal,client}) => {
      if (client === 'beta') return '新对话'
      await gate.hold(signal)
      return '不采纳'
    },uncertain ? {steer:async () => { throw new Error('回执丢失') }} : {})
    const thread = d.project()
    const cmd = d.command('send',{thread,client:'alpha',text:'未完成请求'})
    await gate.reached
    d.command('note',{...cmd,text:'未确认内容'})
    if (!uncertain) d.command('stop',cmd)
    gate.release()
    const b = await d.rt.wait(cmd.batch)
    assert.equal(b.state,uncertain ? 'blocked':'stopped')
    assert.equal(viewBatch(d.rt,b).notes[0].text,'未确认内容')
    await d.send(thread,'切换','beta')
    assert.equal(d.calls.at(-1).data.handoff,undefined)
  }
})

test('旧格式补话没有 call、旧草稿曾标 visible 仍只交接确认内容', async t => {
  const gate = barrier()
  const d = desk(t,async ({signal,data}) => {
    if (data.request === '历史请求') await gate.hold(signal)
    return {answer:'已确认',memory:'历史事实'}
  },{steer:async () => {}})
  const thread = d.project()
  const cmd = d.command('send',{thread,client:'alpha',text:'历史请求'})
  await gate.reached
  d.command('note',{...cmd,text:'历史补话'})
  gate.release()
  const b = await d.rt.wait(cmd.batch)
  delete b.notes[0].call
  const draft = d.store.add(b,'manager','turn','旧输入')
  d.store.change(draft,'被替换的旧稿',{done:true,visible:true})
  d.store.save(b,'legacy-fixture')
  await d.restart()
  await d.send(thread,'恢复')
  assert.equal(d.calls.at(-1).data.handoff,undefined)
  await d.send(thread,'交接','beta')
  const pass = d.calls.at(-1)
  assert.deepEqual(history(pass),['历史请求','历史补话','已确认','恢复','已确认'])
  assert.doesNotMatch(pass.input,/历史事实/)
})

test('管家换客户端只补收尾时看到已确认的补话，原生段没有完整问答凭证时须重新确认', async t => {
  const gate = barrier()
  const writing = barrier()
  const d = desk(t,async ({signal,step,client,data}) => {
    if (step === 'manager' && data.request === '写入样例') {
      await gate.hold(signal)
      return {action:'plan',tasks:[{id:'edit',role:'作者',kind:'write',brief:'准备样例'}]}
    }
    if (step === 'write') {
      await writing.hold(signal)
      return {summary:'候选已准备',files:[{path:'demo.txt',text:'样例'}]}
    }
    if (step === 'review') return {verdict:'pass',summary:'符合要求'}
    if (step === 'close') {
      if (client === 'alpha') throw new Error('模拟收尾断线')
      return {receipt:data.delivery.receipt,answer:'样例已核验',memory:'样例已交付'}
    }
    return '继续'
  },{steer:async () => {}})
  const thread = d.project()
  d.command('permission',{thread,permission:'confirm',collaborators:['beta']})
  const cmd = d.command('send',{thread,client:'alpha',text:'写入样例'})
  await gate.reached
  d.command('note',{...cmd,text:'使用简短的交付说明'})
  gate.release()
  await writing.reached
  d.command('note',{...cmd,actor:'edit',attempt:1,text:'只发给作者'})
  writing.release()
  const b = await d.rt.wait(cmd.batch)
  assert.equal(b.state,'approval',b.error)
  const args = {...cmd,revision:b.proposal.revision}
  d.command('approve',args)
  assert.equal((await d.rt.wait(cmd.batch)).state,'memory-pending')
  assert.equal(d.calls.at(-1).data.requestNotes,undefined)
  d.command('finish',{...args,client:'beta'})
  const done = await d.rt.wait(cmd.batch)
  assert.equal(done.state,'done',done.error)
  assert.deepEqual(d.calls.at(-1).data.requestNotes,['使用简短的交付说明'])
  const old = d.store.session(thread,'manager','alpha')
  for (const n of done.notes) delete n.call
  d.store.save(done,'legacy-fixture')
  const view=d.rt.preview({thread,client:'alpha',text:'还有什么'})
  assert.equal(view.mode,'renew')
  assert.throws(()=>d.command('send',{thread,client:'alpha',text:'还有什么'}),/预览/)
  const continued=await d.send(thread,'还有什么')
  assert.notEqual(d.calls.at(-1).id,old.id)
  assert.equal(handoffReceipt(d.store,d.store.thread(thread),continued).text,view.text)
  assert.deepEqual(history(d.calls.at(-1)),['写入样例','使用简短的交付说明','样例已核验'])
  assert.doesNotMatch(view.text,/只发给作者/)
  assert.doesNotMatch(d.calls.at(-1).input,/样例已交付/)
  assert.ok(d.store.thread(thread).memory.some(m=>m.text==='样例已交付'))
  assert.equal(d.steers.length,2)
})

test('断线恢复不会再发送尚无确认的即时或排队补话', async t => {
  for (const immediate of [false,true]) {
    const gate = barrier()
    const ack = Promise.withResolvers()
    const d = desk(t,async ({signal,client}) => {
      if (client === 'alpha') await gate.hold(signal)
      return '收到'
    },immediate ? {steer:() => ack.promise} : {})
    const thread = d.project()
    const cmd = d.command('send',{thread,client:'alpha',text:'执行中'})
    await gate.reached
    d.command('note',{...cmd,text:'中断前的补充'})
    await d.restartFromSnapshot()
    ack.resolve()
    const b = d.store.batch(cmd.batch)
    assert.equal(b.state,'interrupted')
    assert.equal(b.notes[0].status,immediate ? 'uncertain':'stopped')
    assert.equal(viewBatch(d.rt,b).notes[0].text,'中断前的补充')
    await d.send(thread,'继续','beta')
    assert.equal(d.calls.at(-1).data.handoff,undefined)
    assert.equal(d.steers.length,Number(immediate))
  }
})
