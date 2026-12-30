import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { readReply } from '../../web/desk/ui.js'
import { canSummarize } from '../../src/desk/report.js'
import { receiptHash } from '../../src/executor/publish.js'
import { barrier, desk } from './fixtures.js'

const reader = {id:'source',kind:'read',role:'资料核验',brief:'提取事实和限制',paths:['notes.txt']}
// Force one abbreviation boundary to split a surrogate pair. The middle
// fact is absent both from the short receipt and from the UI's preview.
const full = '结论' + '甲'.repeat(297) + '🧭' + '乙'.repeat(1080) + '原文中段事实' + '丙'.repeat(450) + '末尾限制'
const report = {answer:'只读资料已经汇总',memory:'已确认资料限制'}

function sameText(actual,expected) {
  // Keep a failed test from printing tens of thousands of characters.
  assert.equal(actual.length,expected.length)
  assert.ok(actual === expected,'回执正文与预期不一致')
}

function project(t,{tasks=[reader],read,firstClose} = {}) {
  let closes = 0
  const d = desk(t,call => {
    if (call.step === 'chat') return '独立对话'
    if (call.step === 'manager') return {action:'plan',tasks}
    if (call.step === 'read') return read ? read(call) : {summary:full}
    if (call.step === 'close') {
      if (closes++ > 0) return report
      if (firstClose) return firstClose(call)
      throw new Error('模拟收尾断线')
    }
    throw new Error('只读批次不应调用 ' + call.step)
  })
  const file = join(d.path,'notes.txt')
  writeFileSync(file,'原始资料')
  const thread = d.project()
  d.command('permission',{thread,permission:'read',collaborators:[]})
  return {d,file,thread}
}

async function blocked(t) {
  const sample = project(t)
  const b = await sample.d.send(sample.thread,'核验资料')
  assert.equal(b.state,'blocked')
  assert.equal(b.error,'模拟收尾断线')
  assert.equal(b.tasks[0].status,'done')
  return {...sample,b,task:b.tasks[0],store:sample.d.store}
}

function refuse(d,thread,batch) {
  const initial = d.store.batch(batch)
  const memory = d.store.thread(thread).memory
  const calls = d.calls.length
  const cursor = d.store.cursor()
  const key = randomUUID()
  assert.equal(canSummarize(d.store,d.store.thread(thread),initial),false)
  assert.throws(() => d.command('summarize',{thread,batch,key}))
  assert.equal(d.calls.length,calls)
  assert.equal(d.store.cursor(),cursor)
  assert.equal(d.store.one('SELECT result FROM commands WHERE key=?',key),undefined)
  assert.deepEqual(d.store.batch(batch),initial)
  assert.deepEqual(d.store.thread(thread).memory,memory)
}

test('短回执直接呈现，超过 1000 字的回执提供原文编号并完整交给管家',async t => {
  const exact = '证据齐全'
  const extended = '据'.repeat(1001)
  const {d,thread} = project(t,{
    tasks:[reader,{...reader,id:'extra'}],
    read:({data}) => ({summary:data.id === reader.id ? exact : extended}),
    firstClose:() => report
  })
  const b = await d.send(thread,'分别核实')
  assert.equal(b.state,'done',b.error)
  const [short,long] = b.tasks
  assert.equal(short.longReceipt,false)
  sameText(short.receipt,exact)
  assert.equal(long.longReceipt,true)
  assert.ok(long.receipt.length <= 1000)
  assert.ok(long.receipt.includes('#' + long.call))
  sameText(JSON.parse(d.store.entry(long.call).output).summary,extended)
  sameText(d.calls.at(-1).data.receipts[1].summary,extended)
})

test('只读收尾中断后只重做汇总，保留长回执及原文引用，超出预算仍可检索',async t => {
  const gate = barrier()
  const huge = '超长材料' + '行'.repeat(21000) + '末尾说明'
  const {d,thread,file} = project(t,{
    tasks:[reader,{id:'cross',kind:'read',role:'复核',brief:'核对限制',depends:[reader.id]}],
    read:({data}) => ({summary:data.id === reader.id ? full : huge}),
    firstClose:({signal}) => gate.hold(signal)
  })
  const {batch} = d.command('send',{thread,text:'请按资料做只读核验',client:'alpha'})
  await gate.reached
  await d.restartFromSnapshot()
  const interrupted = d.store.batch(batch)
  assert.equal(interrupted.state,'interrupted')
  const [a,b] = interrupted.tasks
  const rows = d.store.entries(batch)
  for (const [task,original] of [[a,full],[b,huge]]) {
    assert.equal(task.status,'done')
    assert.equal(task.longReceipt,true)
    assert.ok(task.receipt.length <= 1000)
    assert.ok(task.receipt.isWellFormed())
    assert.ok(task.receipt.includes('#' + task.call))
    assert.ok(task.receipt.endsWith(original.slice(-30)))
    sameText(JSON.parse(d.store.entry(task.call).output).summary,original)
    assert.equal(rows.filter(r => r.actor === task.id).length,1)
  }
  assert.ok(!a.receipt.includes('原文中段事实'))
  const dependent = d.calls.find(c => c.data.id === 'cross')
  sameText(dependent.data.upstream[0].summary,full)
  assert.equal(dependent.data.upstream[0].record,a.call)
  assert.ok(d.store.search(thread,'原文中段事实').some(e => e.id === a.call))
  assert.deepEqual(d.store.thread(thread).memory,[])
  const request = {thread,batch,key:randomUUID()}
  assert.equal(canSummarize(d.store,d.store.thread(thread),interrupted),true)
  const accepted = d.command('summarize',request)
  assert.deepEqual(d.command('summarize',request),{...accepted,replay:true})
  const done = await d.rt.wait(batch)
  assert.equal(done.state,'done',done.error)
  assert.equal(JSON.parse(d.store.entry(done.answer).output).answer,report.answer)
  assert.equal(done.reportSession,interrupted.session)
  assert.deepEqual(done.tasks,interrupted.tasks)
  assert.deepEqual(d.calls.map(c => c.step),['manager','read','read','close','close'])
  const last = d.calls.at(-1)
  assert.equal(last.id,d.calls[0].id)
  sameText(last.data.receipts[0].summary,full)
  sameText(last.data.receipts[1].summary,b.receipt)
  assert.equal(last.data.receipts[1].record,b.call)
  assert.equal(d.store.entries(batch).length,rows.length+1)
  assert.equal(d.store.events(thread,0).filter(e => e.kind === 'report-only').length,1)
  assert.deepEqual(d.store.thread(thread).memory.map(m => m.text),[report.memory])
  assert.equal(d.store.publication(batch),undefined)
  assert.deepEqual(readdirSync(d.path),['notes.txt'])
  assert.equal(readFileSync(file,'utf8'),'原始资料')
  assert.throws(() => d.command('summarize',{thread,batch}))
})

test('已取得原文和核验记录但长度检查失败，只复验本次票据和原文',async t => {
  const {d,b,store,thread,task} = await blocked(t)
  // Simulate the gap between receiving the native result and accepting it.
  // Retain the actual issued ticket, session, input version and receipt row.
  task.status = 'failed'
  task.error = '回执缺失或过长'
  for (const field of ['receipt','longReceipt','seal']) delete task[field]
  store.exec("DELETE FROM journal WHERE batch=? AND kind='accepted'",b.id)
  store.save(b,'test-interrupted-accept')
  const cursor = store.cursor()
  assert.equal(canSummarize(store,store.thread(thread),b),true)
  assert.equal(store.cursor(),cursor)
  assert.equal(task.status,'failed')
  d.command('summarize',{thread,batch:b.id})
  const done = await d.rt.wait(b.id)
  assert.equal(done.state,'done',done.error)
  assert.equal(done.tasks[0].longReceipt,true)
  assert.equal(done.tasks[0].call,task.call)
  assert.equal(done.tasks[0].attempt,task.attempt)
  assert.equal(done.tasks[0].ended,task.ended)
  sameText(d.calls.at(-1).data.receipts[0].summary,full)
  assert.deepEqual(d.calls.map(c => c.step),['manager','read','close','close'])
  assert.deepEqual(store.events(thread,0).filter(e => e.kind === 'receipt-rechecked').map(e => e.data.call),[task.call])
})

test('管家在收尾时取消，已有只读回执也不得再次汇总',async t => {
  const gate = barrier()
  const {d,thread} = project(t,{firstClose:({signal}) => gate.hold(signal)})
  const {batch} = d.command('send',{thread,text:'查资料',client:'alpha'})
  await gate.reached
  d.command('stop',{thread,batch})
  const b = await d.rt.wait(batch)
  assert.equal(b.state,'stopped')
  assert.equal(b.tasks[0].status,'done')
  refuse(d,thread,batch)
})

test('助手断线只留下部分文本，不视为完整回执',async t => {
  const {d,thread} = project(t,{read:({onText}) => {
    onText(JSON.stringify({summary:'看似完整'}))
    throw new Error('未收到结束记录')
  }})
  const b = await d.send(thread,'核验')
  assert.equal(b.state,'blocked')
  assert.equal(b.tasks[0].status,'failed')
  assert.equal(d.store.entry(b.tasks[0].call).meta.state,'error')
  refuse(d,thread,b.id)
})

test('缺失任一必需任务，即使剩下的回执全部通过也不能汇总',async t => {
  const {d,thread} = project(t,{
    tasks:[reader,{id:'required',kind:'read',role:'补充核实',brief:'独立验证'}],
    read:({data}) => {
      if (data.id === 'required') throw new Error('第二项无法核实')
      return {summary:'第一项核实通过'}
    }
  })
  const b = await d.send(thread,'请完成两项核验')
  assert.equal(b.state,'blocked')
  assert.deepEqual(b.tasks.map(x => x.status),['done','failed'])
  b.tasks.pop()
  d.store.save(b,'test-missing-task')
  refuse(d,thread,b.id)
})

test('原始请求指向另一对话时，不得带入管家收尾',async t => {
  const {d,thread,b,store} = await blocked(t)
  const other = await d.send(undefined,'另一个对话的材料')
  assert.notEqual(other.thread,thread)
  b.user = other.user
  store.save(b,'test-wrong-request')
  refuse(d,thread,b.id)
})

test('新批次已受理后不能回到旧回执重做汇总',async t => {
  const {d,thread,b} = await blocked(t)
  const next = await d.send(thread,'核验另一项')
  assert.equal(next.state,'done',next.error)
  refuse(d,thread,b.id)
})

test('没有原文摘要的旧版短回执仍可查阅，不能复用为已核验证据',async t => {
  const {d,b,thread,store,task} = await blocked(t)
  delete task.sourceHash
  task.seal = receiptHash(b,task)
  store.exec("UPDATE journal SET data=json_remove(data,'$.sourceHash') WHERE batch=? AND kind='receipt'",b.id)
  store.save(b,'test-old-version')
  refuse(d,thread,b.id)
  sameText(JSON.parse(store.entry(task.call).output).summary,full)
  assert.equal(store.batch(b.id).tasks[0].receipt,task.receipt)
})

for (const [reason,change] of [
  ['助手尝试编号变化',({task}) => task.attempt++],
  ['助手输入版本变化',({task}) => { task.input = 'changed' }],
  ['管家已换任',({store,thread}) => {
    const manager = store.thread(thread)
    manager.epoch++
    store.saveThread(manager)
  }],
  ['助手会话失配',({store,thread,b,task}) =>
    store.bind(thread,b.id+'/'+task.id,task.client,{id:randomUUID(),cursor:task.call})],
  ['管家活动会话凭据丢失',({store,thread,b}) => {
    delete b.session
    store.exec("DELETE FROM sessions WHERE thread=? AND actor='manager'",thread)
  }],
  ['残留未授权的收尾客户端',({b}) => { b.reportClient = 'beta' }],
  ['原始派单票据丢失',({store,b}) => store.exec("DELETE FROM journal WHERE batch=? AND kind='issued'",b.id)],
  ['原文核验事件丢失',({store,b,task}) =>
    store.exec("DELETE FROM journal WHERE batch=? AND kind='receipt' AND json_extract(data,'$.id')=?",b.id,task.call)],
  ['助手原文丢失',({store,task}) => store.exec('DELETE FROM original WHERE id=?',task.call)],
  ['长回执中部被替换',({store,task}) => {
    const row = store.entry(task.call)
    store.change(task.call,row.output.replace('原文中段事实','被替换的结论'),row.meta)
  }],
  ['读过的文件已改变',({file}) => writeFileSync(file,'后续资料')],
  ['读过的文件版本记录丢失',({b,file}) => { b.sources = []; writeFileSync(file,'后续资料') }],
  ['补话送达不明',({b}) => b.notes.push({actor:reader.id,status:'uncertain'})]
]) {
  test('拒绝只读恢复 · ' + reason,async t => {
    const sample = await blocked(t)
    change(sample)
    const {d,thread,b,store} = sample
    store.save(b,'test-missing-evidence')
    refuse(d,thread,b.id)
  })
}

test('汇总进行中文件发生变化，丢弃陈旧收尾和记忆',async t => {
  const {d,b,thread,file} = await blocked(t)
  d.command('summarize',{thread,batch:b.id})
  writeFileSync(file,'其他版本')
  const changed = await d.rt.wait(b.id)
  assert.equal(changed.state,'blocked',changed.error)
  assert.equal(changed.answer,undefined)
  assert.equal(d.store.entry(changed.report).meta.visible,false)
  assert.deepEqual(d.store.thread(thread).memory,[])
  refuse(d,thread,b.id)
})

for (const originallyAllowed of [false,true]) {
  test('收尾客户端须同时得到本批及当前授权 · ' + (originallyAllowed?'已撤销':'事后增加'),async t => {
    const d = desk(t,({step}) => {
      if (step === 'manager') return {action:'plan',tasks:[{id:'edit',role:'编辑',kind:'write',brief:'准备文件'}]}
      if (step === 'write') return {summary:'已准备',files:[{path:'memo.txt',text:'测试文件'}]}
      if (step === 'review') return {summary:'通过',verdict:'pass'}
      if (step === 'close') return {answer:'待核实',memory:'',receipt:'错误回执'}
    })
    const thread = d.project()
    const permission = flag => d.command('permission',{thread,permission:'confirm',collaborators:flag ? ['beta'] : []})
    permission(originallyAllowed)
    const b = await d.send(thread,'创建备忘')
    assert.equal(b.state,'approval',b.error)
    const request = {thread,batch:b.id,revision:b.proposal.revision}
    d.command('approve',request)
    assert.equal((await d.rt.wait(b.id)).state,'memory-pending')
    const file = join(d.path,'memo.txt')
    const original = statSync(file)
    permission(!originallyAllowed)
    assert.throws(() => d.command('finish',{...request,client:'beta'}),/协作客户端/)
    refuse(d,thread,b.id)
    assert.equal(statSync(file).ino,original.ino)
    assert.equal(statSync(file).mtimeMs,original.mtimeMs)
    assert.deepEqual(d.calls.map(c => c.step),['manager','write','review','close'])
    assert.equal(d.store.events(thread,0).filter(e => e.kind === 'authorized').length,1)
  })
}

test('离线助手的长标题不截断，回执预览带编号，管家和原文都能读到中段与结尾',async t=>{
  const d=desk(t),thread=d.project('local')
  const page='<h1>'+full+'</h1>'
  writeFileSync(join(d.path,'index.html'),page)
  const b=await d.send(thread,'检查 index.html','local')
  assert.equal(b.state,'done',b.error)
  const [read]=b.tasks
  assert.equal(read.longReceipt,true)
  assert.ok(read.receipt.includes('#'+read.call))
  assert.ok(read.receipt.includes('末尾限制'))
  assert.ok(!read.receipt.includes('原文中段事实'))
  const original=d.store.entry(read.call)
  const expected='当前主标题为「'+full+'」。'
  sameText(JSON.parse(original.output).summary,expected)
  sameText(d.calls.at(-1).data.receipts[0].summary,expected)
  sameText(JSON.parse(d.store.entry(b.answer).output).answer,expected)
  const html=readReply(original)
  assert.match(html,/原文中段事实/)
  assert.match(html,/客户端原文/)
  assert.deepEqual(readdirSync(d.path),['index.html'])
  assert.equal(readFileSync(join(d.path,'index.html'),'utf8'),page)
})

test('离线读取纯文本时回执与文件内容分开，工作台文本可读，正文不会另写到访达',async t=>{
  const d=desk(t,null,{archive:true}),thread=d.project('local')
  for (const content of ['第一行\n拷贝标记 <img src=x> \n'+full+'\n','']) {
    writeFileSync(join(d.path,'notes.txt'),content)
    const b=await d.send(thread,'读取 notes.txt','local')
    assert.equal(b.state,'done',b.error)
    const original=d.store.entry(b.tasks[0].call)
    const response=JSON.parse(original.output)
    assert.match(response.summary,new RegExp('共 '+[...content].length+' 个字符'))
    assert.equal(response.details??'',content)
    const html=readReply(original)
    if (content) {
      assert.ok(html.includes('第一行\n拷贝标记 &lt;img src=x&gt;'))
      assert.doesNotMatch(html,/<img/)
      assert.match(html,/末尾限制/)
    } else assert.match(html,/文件为空/)
    const info=d.rt.archive.describe({thread,batch:b.id})
    const visible=readdirSync(info.path,{recursive:true}).filter(f=>f.endsWith('.txt'))
      .map(f=>readFileSync(join(info.path,f),'utf8')).join('\n')
    assert.match(visible,/已读取 notes.txt/)
    assert.doesNotMatch(visible,/拷贝标记|原文中段事实|末尾限制/)
    assert.equal(readFileSync(join(d.path,'notes.txt'),'utf8'),content)
  }
})

