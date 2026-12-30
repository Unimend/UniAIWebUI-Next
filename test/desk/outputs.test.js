import test from 'node:test'
import assert from 'node:assert/strict'
import { join,dirname } from 'node:path'
import { chmodSync, mkdirSync, renameSync, symlinkSync, writeFileSync } from 'node:fs'
import { desk } from './fixtures.js'
import { handleOutputs } from '../../src/desk/outputs.js'
import { handle } from '../../src/desk/views.js'
import { Workspace } from '../../src/executor/workspace.js'

const ref = (b,name = 'a.txt') => ({thread:b.thread,batch:b.id,revision:b.proposal.revision,name})
const date = ms => {
  const day = new Date(ms)
  return [day.getFullYear(),day.getMonth()+1,day.getDate()].map(n => String(n).padStart(2,'0')).join('-')
}

// Real publication and actual read-only copies, isolated ledger and files.
// Only model replies and command execution are replaced with test doubles.
function scenario(t) {
  let files
  const d = desk(t,({step,data}) => {
    if (step === 'manager') return {action:'plan',tasks:[{id:'writer',kind:'write',role:'作者',brief:'提交一个版本'}]}
    if (step === 'write') return {summary:'候选完成',files}
    if (step === 'review') return {verdict:'pass',summary:'审查通过'}
    if (step === 'close') return {answer:'已核验',receipt:data.delivery.receipt,memory:''}
    if (step === 'chat') return '独立对话'
  })
  const thread = d.project()
  async function write(changes,action = 'approve',id = thread) {
    files = changes
    const b = await d.send(id,'临时用户提示')
    assert.equal(b.state,'approval',b.error)
    if (!action) return b
    d.command(action,{thread:id,batch:b.id,revision:b.proposal.revision})
    const result = await d.rt.wait(b.id)
    if (action === 'approve') assert.equal(result.state,'done',result.error)
    return result
  }
  const list = args => handleOutputs(d.store,{op:'outputs',...args})
  const read = args => handleOutputs(d.store,{op:'output-text',...args})
  return {d,thread,write,list,read}
}

test('只读交付存档。二次改动、同名多版、翻页、检索与移动工程后导出都定位到原版本', async t => {
  const {d,thread,write,list,read} = scenario(t)
  const one = await write([{path:'a.txt',text:'初版 Morning 🌤️\r\n'},{path:'src/empty.txt',text:''}])
  const two = await write([{path:'a.txt',text:'第二版 晚风'}])
  await d.restart()
  const tasks = d.calls.length
  const moved = join(dirname(d.path),'已迁移')
  renameSync(d.path,moved)
  mkdirSync(d.path)
  writeFileSync(join(d.path,'a.txt'),'伪装成同一工程的新文件')
  const all = await list()
  assert.equal(all.unavailable,0)
  assert.deepEqual(all.items.map(i => i.action),['modified','created','created'])
  assert.deepEqual(all.items.map(i => i.batch),[two.id,one.id,one.id])
  assert.ok(all.items.every(i => i.status === 'verified' && i.thread === thread && !('text' in i)))
  assert.ok(!JSON.stringify(all).includes(d.path))
  assert.ok(!JSON.stringify(all).includes('临时用户提示'))
  assert.ok(!JSON.stringify(all).includes(one.decision.command))
  assert.deepEqual((await list({date:date(two.verified.time)})).items[0],all.items[0])
  assert.deepEqual((await list({date:'2001-03-17'})).items,[])
  const page = await list({limit:1})
  assert.equal(page.items.length,1)
  assert.ok(page.next > 0)
  const rest = await list({before:page.next,limit:1})
  assert.deepEqual([...page.items,...rest.items],all.items)
  assert.equal(rest.next,undefined)
  assert.equal((await list({query:'EMPTY.TXT'})).items[0].name,'src/empty.txt')
  assert.equal((await list({query:'morning'})).items[0].snippet,'初版 Morning 🌤️\r\n')
  assert.deepEqual((await list({query:'伪装成同一工程'})).items,[])
  assert.equal((await read(ref(one))).text,'初版 Morning 🌤️\r\n')
  assert.equal((await read(ref(two))).text,'第二版 晚风')
  assert.equal((await read(ref(one,'src/empty.txt'))).text,'')
  assert.equal(d.calls.length,tasks)
})

test('删除保留事件，候选、拒绝、停止均不可冒充正式产出，删除前的已核验版本仍可读', async t => {
  const {write,list,read} = scenario(t)
  const created = await write([{path:'a.txt',text:'原样'}])
  const deleted = await write([{path:'a.txt',op:'delete'}])
  assert.deepEqual((await list()).items.map(i => i.action),['deleted','created'])
  await assert.rejects(read(ref(deleted)),/删除/)
  assert.equal((await read(ref(created))).text,'原样')
  for (const action of ['reject','stop',null]) {
    const candidate = await write([{path:'a.txt',text:'候选正文'}],action)
    assert.deepEqual((await list({query:'候选正文'})).items,[])
    await assert.rejects(read(ref(candidate)),/核验/)
  }
})

test('对话、批次、版号和路径须同时匹配，独立聊天不进入工程列表', async t => {
  const {d,thread,write,list,read} = scenario(t)
  const other = join(dirname(d.path),'第二个项目')
  mkdirSync(other)
  const otherId = d.command('open',{client:'alpha',path:other}).thread
  const one = await write([{path:'a.txt',text:'甲'}])
  const two = await write([{path:'a.txt',text:'乙'}],'approve',otherId)
  const chat = await d.send(undefined,'独立问答')
  const filtered = await list({thread})
  assert.deepEqual(filtered.items.map(i => i.batch),[one.id])
  assert.ok(!filtered.threads.some(t => t.id === chat.thread))
  assert.deepEqual((await list({query:'第二个项目'})).items.map(i => i.batch),[two.id])
  for (const fields of [{thread:otherId},{batch:two.id},{revision:two.verified.revision},{name:'absent.txt'},
    {name:'../a.txt'},{name:join(d.path,'a.txt')},{name:'.env'},{thread:chat.thread}]) {
    await assert.rejects(read({...ref(one),...fields}))
  }
  for (const filter of [{date:'2026-02-29'},{date:'bad'},{thread:chat.thread},{thread:'other'},{limit:0},
    {query:'x'.repeat(257)},{before:-1}]) await assert.rejects(list(filter))
})

test('授权、程序检查、核验清单、原始副本或同批其他文件变化时拒绝整批，其他批次仍可读', async t => {
  const {d,write,list,read} = scenario(t)
  const first = await write([{path:'a.txt',text:'完整版本'}])
  const b = await write([{path:'a.txt',text:'后续版本'},{path:'b.txt',text:'同批文字'}])
  const deny = async () => {
    const result = await list()
    assert.equal(result.unavailable,1)
    assert.deepEqual(result.items.map(i => i.batch),[first.id])
    await assert.rejects(read(ref(b)),/核验/)
    assert.equal((await read(ref(first))).text,'完整版本')
  }
  for (const tamper of [x => { x.decision.allow = false }, x => { x.proposal.checks[0].ok = false },
    x => { x.reviews.at(-1).verdict = 'return' }, x => { x.tasks[0].receipt += '伪造' }]) {
    const bad = structuredClone(b)
    tamper(bad)
    d.store.save(bad,'fixture')
    await deny()
    d.store.save(b,'restored')
  }
  const proof = d.store.publication(b.id)
  const bad = structuredClone(proof)
  bad.files[1].verified = false
  d.store.publishState(bad)
  await deny()
  d.store.publishState(proof)
  const ws = Workspace.openRevision(d.store.root,b)
  const original = join(ws.base,'a.txt')
  chmodSync(original,0o600)
  writeFileSync(original,'失效')
  await deny()
  writeFileSync(original,'完整版本')
  const sibling = join(ws.revision(b.proposal.number),'b.txt')
  renameSync(sibling,sibling + '.bak')
  symlinkSync(join(d.path,'b.txt'),sibling)
  await deny()
})

test('Runtime 查询分清文件已核验但收尾待补、写入不明及授权事件缺失', async t => {
  const {d,thread,write} = scenario(t)
  const b = await write([{path:'a.txt',text:'交付存档'}])
  const outputs = () => handle(d.rt,{op:'outputs',thread})
  const text = () => handle(d.rt,{op:'output-text',...ref(b)})
  d.store.save({...b,state:'memory-pending'},'fixture')
  assert.equal((await outputs()).items[0].status,'verified')
  assert.equal((await text()).text,'交付存档')
  d.store.save({...b,state:'uncertain'},'fixture')
  assert.deepEqual((await outputs()).items,[])
  await assert.rejects(text(),/核验/)
  d.store.save(b,'fixture')
  d.store.exec("UPDATE journal SET data='{}' WHERE kind='authorized' AND batch=?",b.id)
  assert.equal((await outputs()).unavailable,1)
  await assert.rejects(text(),/核验/)
})
