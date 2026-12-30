import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { sha } from '../../src/common.js'
import { inspect } from '../../src/desk/context.js'
import { buildPlan, beginTask, acceptTask } from '../../src/desk/plan.js'
import { readResult } from '../../src/desk/result-record.js'

// Exercise the real planner, receipt seals and journal query without a
// directory, client, project file or persistent database.
function fixture(t,{reader,summary='资料结论',details='资料依据',rechecked=false}={}) {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec('CREATE TABLE journal(seq INTEGER PRIMARY KEY,thread,batch,kind,data)')
  const thread = {id:'thread',folder:'folder',path:'synthetic',manager:'mgr',epoch:2,
    client:'alpha',permission:'confirm',collaborators:[]}
  const b = {id:'batch',thread:thread.id,manager:thread.manager,epoch:thread.epoch,folder:thread.folder,
    client:'alpha',allowed:['alpha'],session:'manager-session',state:'working'}
  const add = (kind,data) => db.prepare('INSERT INTO journal(thread,batch,kind,data) VALUES(?,?,?,?)')
    .run(thread.id,b.id,kind,JSON.stringify(data))
  const tasks = [
    {id:'scan',kind:'read',role:'核验',brief:'检查资料'},
    {id:'writer',kind:'write',role:'开发',brief:'准备文件'},
    {id:'middle',kind:'read',role:'整理',brief:'提炼资料',depends:['scan']},
    {id:'leaf',kind:'read',role:'对照',brief:'检查提炼结果',depends:['middle']}
  ]
  Object.assign(b,buildPlan({tasks},b,thread))
  add('plan',{tasks:b.tasks.map(j => j.id),review:true})
  const rows = new Map()
  const sessions = new Map([['manager',{id:b.session,cursor:1}]])
  const store = {
    thread:() => structuredClone(thread),
    batches:() => [structuredClone(b)],
    session:(threadId,actor,client) => threadId === thread.id && client === 'alpha' && sessions.get(actor),
    entry:id => rows.get(id),
    rows:(sql,...args) => db.prepare(sql).all(...args)
  }
  let call = 1
  function start(job) {
    const issued = beginTask(b,job)
    add('issued',issued)
    job.session = 'session-' + job.id
    job.call = ++call
    return issued
  }
  for (const job of b.tasks) {
    const ticket = start(job)
    if (job.id === reader) break
    const result = job.id === 'scan' ? {summary,details} : {summary:job.role + '结论',details:'开发内部信息'}
    const output = JSON.stringify({...result,prompt:'隐藏提示词',files:[{path:'hidden',text:'隐藏文件'}]})
    const meta = {stage:job.kind,state:'done',done:true,client:job.client,attempt:job.attempt,
      session:job.session,inputVersion:job.input}
    rows.set(job.call,{id:job.call,thread:thread.id,batch:b.id,actor:job.id,kind:'turn',input:'角色提示词',output,meta})
    sessions.set(b.id + '/' + job.id,{id:job.session,cursor:job.call})
    job.sourceHash = sha(output)
    add('receipt',{id:job.call,actor:job.id,sourceHash:job.sourceHash})
    acceptTask(b,job,ticket,result.summary)
    if (rechecked) add('receipt-rechecked',{...ticket,call:job.call,seal:job.seal})
    else add('accepted',{...ticket,session:job.session,seal:job.seal})
  }
  if (reader === 'review') {
    b.state = 'reviewing'
    b.proposal = {revision:'revision'}
    start(b.reviewer)
  } else if (!reader) b.state = 'closing'
  const actor = reader === 'review' ? b.reviewer : b.tasks.find(j => j.id === reader) ?? null
  const [source,writer,middle] = b.tasks
  const row = rows.get(source.call)
  const get = (id = source.call,options) => readResult(store,thread,b,actor,id,options)
  return {thread,b,source,writer,middle,row,sessions,store,db,add,actor,get}
}

test('管家通过原文编号读取超过单页的完整结论和只读详情',t => {
  const summary = '甲'.repeat(15999) + '🧭' + '中段'.repeat(3900)
  const details = '补充证据，条件尚未核实'
  const {source,get} = fixture(t,{summary,details,rechecked:true})
  const first = get()
  assert.equal(first.id,source.call)
  assert.equal(first.role,source.role)
  assert.equal(first.offset,0)
  assert.equal(first.next,16000)
  assert.equal(first.total,Array.from(summary+details).length)
  assert.ok(first.summary.endsWith('🧭'))
  assert.equal(first.details,undefined)
  const rest = get(first.id,{offset:first.next,length:32000})
  assert.ok(first.summary + rest.summary === summary)
  assert.equal(rest.details,details)
  assert.equal(rest.next,undefined)
  assert.equal(rest.total,first.total)
  assert.doesNotMatch(JSON.stringify([first,rest]),/隐藏|角色提示词|开发内部信息/)
})

test('每次只读一个字，跨过正文与详情边界，代理对不会断开或重复',t => {
  const {get,source} = fixture(t,{summary:'甲🚲乙',details:'附📚'})
  let text = ''
  for (let offset = 0; offset < 5; offset++) {
    const part = get(source.call,{offset,length:1})
    assert.equal(part.offset,offset)
    assert.equal(part.total,5)
    assert.equal(part.next,offset === 4 ? undefined : offset + 1)
    assert.equal(part.summary === '',offset >= 3)
    const single = part.summary + (part.details ?? '')
    assert.equal(Array.from(single).length,1)
    assert.ok(single.isWellFormed())
    text += single
  }
  assert.equal(text,'甲🚲乙附📚')
})

test('普通助手仅可引用直接依赖，拒绝旁支、间接依赖、自身和伪造的审查身份',t => {
  const direct = fixture(t,{reader:'middle'})
  assert.equal(direct.get().details,'资料依据')
  assert.throws(() => direct.get(direct.writer.call))
  assert.throws(() => direct.get(direct.actor.call))
  const leaf = fixture(t,{reader:'leaf'})
  assert.equal(leaf.get(leaf.middle.call).summary,'整理结论')
  assert.throws(() => leaf.get())
  assert.throws(() => readResult(leaf.store,leaf.thread,leaf.b,{...leaf.actor,kind:'review'},leaf.source.call))
  assert.throws(() => readResult(leaf.store,leaf.thread,leaf.b,{...leaf.actor,attempt:0},leaf.middle.call))
})

test('审查可引用本批开发和研究，开发的详情、文件和任意对象字段不向外传递',t => {
  const {get,source,writer} = fixture(t,{reader:'review',details:{files:['隐藏文件']}})
  assert.deepEqual(get(),{id:source.call,role:'核验',summary:'资料结论',offset:0,total:4})
  assert.deepEqual(get(writer.call),{id:writer.call,role:'开发',summary:'开发结论',offset:0,total:4})
})

test('读取时复核派单时的依赖与审查版本，不能临时增加依赖或读取已失效的审查材料',t => {
  const leaf = fixture(t,{reader:'leaf'})
  leaf.actor.depends.push('scan')
  assert.throws(() => leaf.get(),/依赖/)
  const reviewer = fixture(t,{reader:'review'})
  reviewer.b.proposal.revision = 'new-revision'
  assert.throws(() => reviewer.get(),/审查版本/)
})

test('按需读取不修改当前任务、会话游标、原文或事件',t => {
  const {get,b,source,row,db,sessions} = fixture(t,{reader:'middle'})
  const original = structuredClone({b,row,sessions})
  const journal = db.prepare('SELECT * FROM journal ORDER BY seq')
  const events = journal.all()
  get(source.call,{length:2})
  get(source.call,{offset:2})
  assert.deepEqual({b,row,sessions},original)
  assert.deepEqual(journal.all(),events)
})

test('取材接口按结果编号分页，收尾时不能夹带工程或其他原文请求',t => {
  const {store,thread,b,source} = fixture(t)
  const query = {action:'inspect',result:source.call,offset:3,length:2}
  const close = request => inspect(store,thread,b,null,null,request,'close')
  assert.deepEqual(close(query),{result:{
    id:source.call,role:'核验',summary:'论',details:'资',offset:3,next:5,total:8
  }})
  for (const other of [{record:source.call},{memory:true},{files:['example.txt']}]) {
    assert.throws(() => close({...query,...other}),/收尾/)
  }
  const downstream = fixture(t,{reader:'middle'})
  const read = request => inspect(downstream.store,downstream.thread,downstream.b,downstream.actor,null,request,'read')
  assert.equal(read({...query,result:downstream.source.call}).result.summary,'论')
  assert.throws(() => read({action:'inspect',record:downstream.source.call}))
  assert.throws(() => read({...query,result:downstream.writer.call}))
})

test('无效编号、负偏移、空页、超长与非整数字段均拒绝',t => {
  const {get,source} = fixture(t)
  for (const id of [0,-1,1.5,'2',1,999]) assert.throws(() => get(id))
  for (const options of [{length:0},{length:32001},{length:2.5},{length:'10'},
    {offset:-1},{offset:8},{offset:0.5},{offset:Infinity}]) assert.throws(() => get(source.call,options))
})

for (const [reason,change] of [
  ['批次已取消',({b}) => { b.cancelled = true }],
  ['已停止部分助手',({b}) => { b.partialStop = true }],
  ['任务未完成',({source}) => { source.status = 'running' }],
  ['缺少必需任务',({b}) => b.tasks.pop()],
  ['新批次取代当前批次',({store,b}) => { store.batches = () => [{...b,id:'new'}] }],
  ['管家任期改变',({thread}) => thread.epoch++],
  ['收尾客户端未获准',({b}) => { b.reportClient = 'beta' }],
  ['原始会话已变更',({sessions}) => { sessions.get('batch/scan').id = 'another' }],
  ['原文跨项目',({row}) => { row.thread = 'other' }],
  ['原文跨批次',({row}) => { row.batch = 'other' }],
  ['原文来自别的角色',({row}) => { row.actor = 'writer' }],
  ['原文阶段错误',({row}) => { row.meta.stage = 'manager' }],
  ['原文尚未完成',({row}) => { row.meta.state = 'streaming' }],
  ['原文被修改',({row}) => { row.output = JSON.stringify({summary:'错误结论'}) }],
  ['原文属于旧尝试',({row}) => row.meta.attempt--],
  ['输入版本错误',({row}) => { row.meta.inputVersion = 'wrong' }],
  ['回执摘要被替换',({source}) => { source.receipt = '伪造摘要' }],
  ['缺少原文摘要',({source}) => { delete source.sourceHash }],
  ['缺少原文核验记录',({db}) => db.exec("DELETE FROM journal WHERE kind='receipt'")],
  ['缺少验收记录',({db}) => db.exec("DELETE FROM journal WHERE kind='accepted'")],
  ['已派出新尝试',({add,source,b}) => add('issued',{batch:b.id,id:source.id,attempt:2,epoch:b.epoch,input:source.input})]
]) {
  test('拒绝读取结果 · ' + reason,t => {
    const sample = fixture(t)
    change(sample)
    assert.throws(() => sample.get())
  })
}
