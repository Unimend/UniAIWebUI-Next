import test from 'node:test'
import assert from 'node:assert/strict'
import { createCommands,createDrafts,scopedStorage } from '../../web/desk/commands.js'

const draft = {op:'send',client:'local',thread:undefined,text:'这段正文仅供本次发送'}
const approval = {op:'approve',batch:'batch-id',revision:'revision-id',thread:'A'}
const interrupted = () => { throw new Error('连接中断') }
const refused = () => { throw Object.assign(new Error('拒绝请求'),{known:true}) }
const uncertain = e => e.uncertain === true && !e.known

function tab() {
  const entries = new Map()
  const sent = [], checked = []
  const storage = {
    getItem:k => entries.get(k) ?? null,
    setItem:(k,v) => entries.set(k,v),
    removeItem:k => entries.delete(k)
  }
  const page = (send = interrupted,lookup = interrupted) => createCommands({
    storage,
    send(body) { sent.push(body); return send(body) },
    lookup(key) { checked.push(key); return lookup(key) }
  })
  return {page,sent,checked,entries,storage}
}

test('先保存命令编号与指纹，发送快照不受草稿改动影响，受理后清除', async () => {
  const {page,sent,entries} = tab()
  const reply = Promise.withResolvers()
  const started = Promise.withResolvers()
  const commands = page(() => { started.resolve(); return reply.promise })
  const body = {...draft}
  const request = commands.command(body)
  body.text = '另一个草稿'
  await started.promise
  assert.equal(sent[0].text,draft.text)
  assert.equal(entries.size,1)
  const [raw] = entries.values()
  const record = JSON.parse(raw)
  assert.deepEqual(Object.keys(record).sort(),['fingerprint','key'])
  assert.equal(record.key,sent[0].key)
  assert.match(record.fingerprint,/^[a-f0-9]{64}$/)
  assert.ok(!raw.includes(draft.text))
  assert.equal(commands.pendingKey(),sent[0].key)
  assert.equal(await commands.recover(),null)
  reply.resolve({thread:'new-thread'})
  assert.deepEqual(await request,{thread:'new-thread'})
  assert.equal(commands.pendingKey(),null)
  assert.equal(entries.size,0)
})

test('并发双击共享请求，键顺序不影响指纹，其他命令不能越过在途请求', async () => {
  const {page,sent} = tab()
  const response = Promise.withResolvers()
  const {command} = page(() => response.promise)
  const a = command(draft)
  const b = command({text:draft.text,client:'local',op:'send'})
  assert.equal(a,b)
  await assert.rejects(command(approval),uncertain)
  response.resolve({thread:'one'})
  assert.deepEqual(await a,{thread:'one'})
  assert.deepEqual(await command(draft),{thread:'one'})
  assert.equal(sent.length,1)
})

test('消息响应丢失后刷新，仅查询受理编号，匹配原草稿，保留编辑后的正文', async () => {
  const {page,sent,checked} = tab()
  await assert.rejects(page().command(draft),uncertain)
  const key = sent[0].key
  const result = {thread:'new-thread',batch:'first'}
  const restored = page(undefined,() => ({accepted:true,result}))
  assert.equal(restored.pendingKey(),key)
  assert.deepEqual(checked,[])
  const receipt = await restored.recover()
  assert.equal(receipt.accepted,true)
  assert.equal(receipt.key,key)
  assert.deepEqual(receipt.result,result)
  assert.ok(await receipt.matches({text:draft.text,op:'send',client:'local'}))
  assert.ok(!await receipt.matches({...draft,text:'新正文'}))
  assert.ok(!await receipt.matches({...draft,thread:'other'}))
  assert.equal(await restored.recover(),null)
  assert.equal(await page().recover(),null)
  assert.deepEqual(checked,[key])
  assert.equal(sent.length,1)
})

test('审批响应不明时，切换项目或更换审批版本均不得覆盖，重复原审批只查询', async () => {
  const {page,sent,checked} = tab()
  await assert.rejects(page().command(approval),uncertain)
  const key = sent[0].key
  const result = {batch:approval.batch,revision:approval.revision}
  const restored = page(undefined,() => ({accepted:true,result}))
  await assert.rejects(restored.command({...draft,thread:'B'}),uncertain)
  await assert.rejects(restored.command({...approval,revision:'another'}),uncertain)
  assert.equal(restored.pendingKey(),key)
  assert.deepEqual(await restored.command(approval),result)
  assert.equal(restored.pendingKey(),null)
  assert.deepEqual(checked,[key])
  assert.equal(sent.length,1)
})

test('查询未受理不会自动发送，用户再次明确操作时复用先前编号', async () => {
  const {page,sent,checked} = tab()
  await assert.rejects(page().command(approval),uncertain)
  const restored = page(() => ({batch:approval.batch}),() => ({accepted:false}))
  const receipt = await restored.recover()
  assert.equal(receipt.accepted,false)
  assert.equal(sent.length,1)
  assert.equal(restored.pendingKey(),null)
  assert.equal(await restored.recover(),null)
  assert.deepEqual(checked,[sent[0].key])
  assert.deepEqual(await restored.command(approval),{batch:approval.batch})
  assert.equal(sent.length,2)
  assert.deepEqual(sent[1],sent[0])
})

test('已知发送失败可清除，查询失败或回执格式异常仍须保留编号', async () => {
  const {page,sent} = tab()
  const bad = page(refused)
  await assert.rejects(bad.command(approval),{known:true})
  assert.equal(bad.pendingKey(),null)
  await assert.rejects(page().command(draft),uncertain)
  const key = sent.at(-1).key
  for (const lookup of [refused,interrupted,() => null,() => ({accepted:'false'})]) {
    const restored = page(undefined,lookup)
    await assert.rejects(restored.recover(),uncertain)
    assert.equal(restored.pendingKey(),key)
  }
  assert.equal(sent.length,2)
})

test('并发查询只读取一次，查询尚未返回时禁止新命令', async () => {
  const {page,sent,checked} = tab()
  await assert.rejects(page().command(draft),uncertain)
  const reply = Promise.withResolvers()
  const restored = page(undefined,() => reply.promise)
  const checks = [restored.recover(),restored.recover()]
  await assert.rejects(restored.command(approval),uncertain)
  reply.resolve({accepted:true,result:{thread:'new-thread'}})
  for (const receipt of await Promise.all(checks)) assert.equal(receipt.accepted,true)
  assert.deepEqual(checked,[sent[0].key])
  assert.equal(sent.length,1)
})

test('再次点击未核实命令只查询，查无记录时不在这次点击中重发', async () => {
  const {page,sent,checked} = tab()
  await assert.rejects(page().command(draft),uncertain)
  const restored = page(() => ({thread:'B'}),() => ({accepted:false}))
  await assert.rejects(restored.command(draft),{known:true})
  assert.deepEqual(checked,[sent[0].key])
  assert.equal(sent.length,1)
  assert.equal(restored.pendingKey(),null)
  await restored.command({...draft,thread:'B'})
  assert.notEqual(sent[1].key,sent[0].key)
})

test('前一页的迟到回执不能清除新命令的待核对编号', async () => {
  const {page,sent} = tab()
  const started = Promise.withResolvers()
  const reply = Promise.withResolvers()
  const old = page(() => { started.resolve(); return reply.promise })
  const request = old.command(draft)
  await started.promise
  const result = {thread:'A'}
  const restored = page(undefined,() => ({accepted:true,result}))
  await restored.recover()
  await assert.rejects(restored.command(approval),uncertain)
  const second = sent[1].key
  reply.resolve(result)
  await request
  assert.equal(restored.pendingKey(),second)
  assert.notEqual(second,sent[0].key)
})

test('存储不可用或调用方传入编号时，不发送有副作用的请求', async () => {
  const {page,sent,storage} = tab()
  const {command} = page()
  await assert.rejects(command({...draft,key:'client-defined-key'}),/命令格式/)
  storage.setItem = () => { throw new Error('quota') }
  await assert.rejects(command(approval),/未发送/)
  storage.getItem = () => 'broken'
  await assert.rejects(command(draft),uncertain)
  assert.deepEqual(sent,[])
})

test('模型档位和手工交接随命令绑定，刷新时可只按目标、客户端与草稿核对受理，浏览器不落交接正文',async()=>{
  const {page,entries,sent}=tab()
  const original={...draft,thread:'same-project'}
  const request={...original,model:'example',effort:'high',handoff:{digest:'v2',edited:'限定范围的材料'}}
  await assert.rejects(page().command(request),uncertain)
  assert.doesNotMatch([...entries.values()].join(''),/限定范围的材料|这段正文|same-project/)
  const receipt=await page(undefined,()=>({accepted:true,result:{thread:original.thread,batch:'new'}})).recover()
  assert.ok(await receipt.matches(request))
  assert.ok(!await receipt.matches(original))
  assert.ok(await receipt.matchesDraft(original))
  for (const change of [{client:'other'},{thread:'another'},{text:'换了正文'},{op:'note'}])
    assert.ok(!await receipt.matchesDraft({...original,...change}))
  assert.equal(sent.length,1)
})

test('共享同一站点的两个工作台只恢复各自的草稿和待核对命令，不收编旧存储',async()=>{
  const {storage}=tab()
  const key='uniai.draft.new.manager'
  storage.setItem(key,'旧页面草稿')
  storage.setItem('uniai.pendingCommand','旧记录')
  for (const value of ['',undefined,'../',{},'a'.repeat(16)]) assert.throws(()=>scopedStorage(storage,value))
  const scope=s=>scopedStorage(storage,s.repeat(32))
  const pending=s=>createCommands({storage:scope(s),send:interrupted,lookup:interrupted})
  const draftA=createDrafts(scope('a'),assert.fail)
  const draftB=createDrafts(scope('b'),assert.fail)
  assert.equal(draftA.getItem(key),null)
  draftA.setItem(key,'讨论配色')
  await assert.rejects(pending('a').command(draft),uncertain)
  const receipt=pending('a').pendingKey()
  assert.ok(receipt)
  assert.equal(draftB.getItem(key),null)
  assert.equal(pending('b').pendingKey(),null)
  draftB.setItem(key,'新建网页')
  await assert.rejects(pending('b').command(draft),uncertain)
  assert.notEqual(pending('b').pendingKey(),receipt)
  assert.equal(pending('a').pendingKey(),receipt)
  assert.equal(scope('a').getItem(key),'讨论配色')
  draftA.removeItem(key)
  assert.equal(scope('b').getItem(key),'新建网页')
  assert.equal(storage.getItem(key),'旧页面草稿')
  assert.equal(storage.getItem('uniai.pendingCommand'),'旧记录')
})

