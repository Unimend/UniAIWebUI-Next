import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { handle } from '../../src/desk/views.js'
import { desk, barrier } from './fixtures.js'

const reader = {id:'reader',kind:'read',role:'资料助手',brief:'总结资料'}
const dependent = {...reader,id:'report',role:'汇总助手',depends:['reader']}
const writer = {id:'editor',kind:'write',role:'编辑',brief:'准备文本',paths:['memo.txt']}

function begin(d, client = 'alpha', text = '处理任务') {
  const thread = d.project(client)
  return d.command('send',{thread,client,text})
}

test('单停助手保留独立分支回执，受阻后继不启动，不进入审查或提交', async t => {
  const first = barrier()
  const second = barrier()
  const d = desk(t,async ({step,signal}) => {
    if (step === 'manager') return {action:'plan',tasks:[reader,dependent,writer]}
    if (step === 'read') await first.hold(signal)
    if (step === 'write') {
      await second.hold(signal)
      return {summary:'文本已准备',files:[{path:'memo.txt',text:'不可自动提交'}]}
    }
  })
  const command = begin(d)
  await Promise.all([first.reached,second.reached])
  d.command('stop',{...command,actor:'reader',attempt:1})
  second.release()
  const b = await d.rt.wait(command.batch)
  assert.equal(b.state,'stopped',b.error)
  assert.equal(b.tasks.find(j => j.id === 'reader').status,'stopped')
  assert.equal(b.tasks.find(j => j.id === 'editor').receipt,'文本已准备')
  assert.equal(b.tasks.find(j => j.id === 'report').status,'blocked')
  assert.deepEqual(d.calls.map(c => c.step),['manager','read','write'])
  assert.equal(b.proposal,undefined)
  assert.equal(existsSync(join(d.path,'memo.txt')),false)
})

test('定向排队补话只交到目标会话，等待中助手首轮带入，进行中助手继续同一会话', async t => {
  const gate = barrier()
  const d = desk(t,async ({step,data,signal}) => {
    if (step === 'manager') return {action:'plan',tasks:[reader,dependent]}
    if (step === 'read' && data.id === 'reader') {
      await gate.hold(signal)
      return {summary:'最初结果'}
    }
    if (step === 'supplement') return {summary:'修订结果'}
    if (step === 'read') return {summary:'已汇总'}
    if (step === 'close') return {answer:'结束',memory:''}
  })
  const command = begin(d)
  await gate.reached
  const a = d.command('note',{...command,actor:'reader',attempt:1,text:'修订结果'})
  const b = d.command('note',{...command,actor:'report',attempt:0,text:'用一句话概括'})
  assert.equal(a.status,'queued')
  assert.equal(b.status,'queued')
  gate.release()
  const done = await d.rt.wait(command.batch)
  assert.equal(done.state,'done',done.error)
  assert.deepEqual(done.notes.map(n => n.status),['delivered','delivered'])
  const [,read,supplement,report] = d.calls
  assert.equal(supplement.id,read.id)
  assert.notEqual(report.id,read.id)
  assert.deepEqual(supplement.data.notes,['修订结果'])
  assert.deepEqual(report.data.notes,['用一句话概括'])
  assert.equal(report.data.upstream[0].summary,'修订结果')
  const rows = await handle(d.rt,{op:'entries',...command,actor:'reader'})
  assert.deepEqual(rows.map(r => r.kind),['turn','note','turn'])
  assert.equal(rows[1].id,a.note)
})

for (const lost of [false,true]) {
  test(lost ? '即时补话回执丢失时中止，不重复投递或写入' : '即时补话绑定当前助手，不新增回合', async t => {
    const gate = barrier()
    const d = desk(t,async ({step,signal}) => {
      if (step === 'manager') return {action:'plan',tasks:[writer]}
      if (step === 'write') {
        await gate.hold(signal)
        return {summary:'候选已准备',files:[{path:'memo.txt',text:'文件内容'}]}
      }
      if (step === 'review') return {verdict:'pass',summary:'复核通过'}
    },{steer:async () => { if (lost) throw new Error('未收到回执') }})
    const command = begin(d)
    await gate.reached
    const note = d.command('note',{...command,actor:'editor',attempt:1,text:'补充文件内容'})
    assert.equal(note.status,'sending')
    gate.release()
    const b = await d.rt.wait(command.batch)
    assert.equal(b.state,lost ? 'blocked' : 'approval',b.error)
    assert.equal(b.notes[0].status,lost ? 'uncertain' : 'delivered')
    assert.equal(d.steers.length,1)
    assert.equal(d.steers[0].id,d.calls[1].id)
    assert.match(d.steers[0].text,/补充文件内容/)
    assert.ok(!d.calls.some(c => c.step === 'supplement'))
    assert.equal(existsSync(join(d.path,'memo.txt')),false)
  })
}

test('返工时第一轮的补话或停止不能打断第二轮', async t => {
  const gate = barrier()
  const d = desk(t,async ({step,data,signal}) => {
    if (step === 'manager') return {action:'plan',tasks:[writer]}
    if (step === 'write') {
      if (data.attempt === 2) await gate.hold(signal)
      return {summary:'已编辑',files:[{path:'memo.txt',text:'版本' + data.attempt}]}
    }
    if (step === 'review') return data.attempt === 1 ?
      {verdict:'return',authors:['editor'],summary:'请更新'} :
      {verdict:'pass',summary:'通过'}
  })
  const command = begin(d)
  await gate.reached
  const stale = {...command,actor:'editor',attempt:1}
  assert.throws(() => d.command('note',{...stale,text:'过期补话'}))
  assert.throws(() => d.command('note',{...stale,attempt:0,text:'已过期的排队补话'}))
  assert.throws(() => d.command('stop',stale))
  gate.release()
  const result = await d.rt.wait(command.batch)
  assert.equal(result.state,'approval',result.error)
  assert.deepEqual(result.notes,[])
})

test('即时补话发送中停止任务，迟到确认不能再次改写已终止批次', async t => {
  const ask = barrier()
  const late = Promise.withResolvers()
  const d = desk(t,async ({signal}) => {
    await ask.hold(signal)
    return '已完成'
  },{steer:() => late.promise})
  const command = begin(d)
  await ask.reached
  const sent = d.command('note',{...command,actor:'manager',text:'补充条件'})
  assert.equal(sent.status,'sending')
  d.command('stop',{...command,actor:'manager'})
  const completion = d.rt.wait(command.batch)
  await new Promise(resolve => setImmediate(resolve))
  late.resolve()
  const stopped = await completion
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(stopped.state,'stopped')
  assert.notEqual(stopped.notes[0].status,'sending')
  assert.deepEqual(d.store.batch(command.batch).notes,stopped.notes)
})

test('离线管家在派单前收到补充，首版候选就使用新标题', async t => {
  const d = desk(t)
  const command = begin(d,'local','创建名为「初稿」的网页')
  const sent = d.command('note',{...command,actor:'manager',text:'把标题改为「更新」'})
  assert.equal(sent.status,'queued')
  const b = await d.rt.wait(command.batch)
  assert.equal(b.state,'approval',b.error)
  assert.equal(b.notes[0].status,'delivered')
  assert.equal(b.reviews.length,1)
  const changes = await handle(d.rt,{op:'changes',...command,revision:b.proposal.revision})
  assert.match(changes[0].text,/<h1>更新<\/h1>/)
})

test('离线模式开发期间补充给管家的标题要求，须由原作者处理并重新审查', async t => {
  const gate = barrier()
  const d = desk(t,async ({step,data,signal}) => {
    if (step === 'write' && data.attempt === 1) await gate.hold(signal)
  })
  const command = begin(d,'local','创建名为「初稿」的网页')
  await gate.reached
  const note = d.command('note',{...command,actor:'manager',text:'把标题改为「新标题」'})
  assert.equal(note.status,'queued')
  gate.release()
  const b = await d.rt.wait(command.batch)
  assert.equal(b.state,'approval',b.error)
  assert.equal(b.notes[0].status,'delivered')
  const authors = d.calls.filter(c => c.step === 'write')
  assert.equal(authors.length,2)
  assert.equal(authors[0].id,authors[1].id)
  assert.equal(b.reviews.length,2)
  const changes = await handle(d.rt,{op:'changes',...command,revision:b.proposal.revision})
  assert.match(changes[0].text,/<h1>新标题<\/h1>/)
  assert.equal(existsSync(join(d.path,'index.html')),false)
})
