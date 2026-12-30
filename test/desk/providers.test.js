import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { setImmediate as tick } from 'node:timers/promises'
import { AcpSession } from '../../src/providers/acp.js'
import { TemporaryThreads,codexHome } from '../../src/providers/codex-existing.js'
import { codexIdentity } from '../../src/providers/login.js'
import { CodexSession } from '../../src/providers/codex.js'
import { Peer, usageOf } from '../../src/providers/peer.js'
import { binary, openOfficial, clients, launch, clientOptions, clientDiagnostic, validateSelection } from '../../src/providers/official.js'

// Wire-level fixtures: no CLI, account, network, native session or quota.
function wire(t, Session = AcpSession) {
  const child = Object.assign(new EventEmitter(), {
    stdin:new PassThrough(), stdout:new PassThrough(), stderr:new PassThrough(),
    kill() { this.stdout.end(); this.stderr.end() }
  })
  const sent = []
  child.stdin.on('data', value => sent.push(JSON.parse(value)))
  const session = new Session(child)
  t.after(() => session.close())
  const send = payload => child.stdout.write(JSON.stringify(payload) + '\n')
  const answer = async (method, result, error) => {
    await tick()
    const last = sent.at(-1)
    assert.equal(last?.method,method)
    send({ id:last.id, result, error })
    await tick()
  }
  const chunk = (text, sessionId = session.id, sessionUpdate = 'agent_message_chunk') =>
    send({ method:'session/update', params:{ sessionId, update:{ sessionUpdate, content:{ type:'text', text } } } })
  const controller = new AbortController()
  const seen = []
  const ask = (onActivity,choices) => session.ask('request',{
    signal:controller.signal, onText:text => seen.push(text), onActivity, ...choices
  })
  return { session, sent, send, answer, chunk, ask, seen, controller, child }
}

const hello = { protocolVersion:1, agentCapabilities:{ loadSession:true } }
const previous = { id:'known', model:'Gemini Flash', modelId:'gemini-1' }
const ready = { sessionId:'new', models:{ currentModelId:'gemini-1',
  availableModels:[{name:'Gemini Flash',modelId:'gemini-1'}] } }
const done = { stopReason:'end_turn' }

test('默认禁止真实会话、个人配置和旧密钥串入口，客户端列表与探测不唤醒本机程序',async()=>{
  assert.deepEqual(clients().filter(c=>c.available).map(c=>c.id),['local'])
  for (const client of ['gemini','codex','grok']) {
    assert.equal(binary(client),null)
    assert.throws(()=>launch(client,'/tmp/unused'),e=>e.isolationBlocked===true)
    const state=await clientOptions(client,'/tmp/unused')
    assert.equal(state.status,'unavailable')
    assert.deepEqual(state.models,[])
    await assert.rejects(openOfficial(client,null,undefined,{},new AbortController().signal),e=>e.isolationBlocked===true)
  }
})

test('ACP only loads its registered session, ignores replay, and keeps the confirmed model when metadata is omitted', async t => {
  const {session,sent,send,answer,chunk,ask,seen} = wire(t)
  const opening = session.open('gemini','/empty',previous)
  await answer('initialize',hello)
  assert.deepEqual(sent.at(-1).params,{ cwd:'/empty', mcpServers:[], sessionId:'known' })
  chunk('replayed history','known')
  await answer('session/load',{})
  await opening
  assert.equal(session.modelId,'gemini-1')
  const response = ask()
  chunk('someone else','other')
  chunk('internal','known','agent_thought_chunk')
  chunk('one')
  chunk(' two')
  send({ id:sent.at(-1).id, result:{ ...done, usage:{ totalTokens:24, inputTokens:14, outputTokens:8, cachedReadTokens:2 } } })
  assert.deepEqual(await response, { text:'one two', tokens:24, input:14, output:8, cached:2 })
  assert.deepEqual(seen,['one','one two'])
  assert.deepEqual(sent.map(m => m.method),['initialize','session/load','session/prompt'])
})

test('ACP prefers resume and confirms model selection on the registered session', async t => {
  const {session,sent,answer} = wire(t)
  const opening = session.open('gemini','/empty',previous)
  await answer('initialize',{ ...hello,agentCapabilities:{loadSession:true,sessionCapabilities:{resume:{}}} })
  const model = { id:'model',currentValue:'other',options:[{ options:[
    {name:'Other',value:'other'}, {name:'Gemini Flash',value:'gemini-1'}
  ] }] }
  await answer('session/resume',{ sessionId:'known',configOptions:[model] })
  assert.deepEqual(sent.at(-1).params,{ sessionId:'known', configId:'model', value:'gemini-1' })
  await answer('session/set_config_option',{ configOptions:[{ ...model,currentValue:'gemini-1' }] })
  await opening
  assert.equal(session.id,'known')
  assert.equal(session.model,previous.model)
})

test('ACP never replaces a lost session. Only a confirmed missing original session gets nativeInvalid',async t=>{
  for (const [method,error,invalid] of [
    ['session/load',{code:-32002,message:'Resource not found',data:{sessionId:'known'}},true],
    ['session/resume',{code:-32002,message:'Session not found'},true],
    ['session/load',{code:-32002,message:'Resource not found'},false],
    ['session/load',{code:-32002,message:'File not found',data:{sessionId:'known'}},false],
    ['session/load',{code:-32002,message:'Session not found',data:{sessionId:'other'}},false],
    ['session/load',{code:-32603,message:'Session not found'},false],
    ['session/load',{code:-32000,message:'Sign in'},false],
    [null,null,false]
  ]) {
    const {session,answer,sent}=wire(t)
    const opening=assert.rejects(session.open('gemini','/empty',previous),e=>
      !!e.nativeInvalid === invalid && (!invalid || e.notDispatched === true))
    const caps = method==='session/resume' ? {sessionCapabilities:{resume:{}}} : {loadSession:!!method}
    await answer('initialize',{protocolVersion:1,agentCapabilities:caps})
    if (method) await answer(method,undefined,error)
    await opening
    assert.deepEqual(sent.map(m=>m.method),['initialize',...(method?[method]:[])])
  }
})

test('Codex only marks an absent rollout when the failed resume names the exact registered thread',async t=>{
  for (const [method,code,id,invalid] of [
    ['thread/resume',-32600,'known',true], ['thread/resume',-32600,'known-suffix',false],
    ['thread/resume',-32603,'known',false], ['thread/start',-32600,'known',false]
  ]) {
    const {session,answer,sent}=wire(t,CodexSession)
    const opening = assert.rejects(session.open('codex','/empty',method==='thread/resume'?previous:null),
      e=>!!e.nativeInvalid===invalid && (!invalid || e.notDispatched===true) && !e.busyThread)
    await answer('initialize',{})
    await answer('account/read',{account:{type:'chatgpt'}})
    await answer(method,undefined,{code,message:'no rollout found for thread id '+id})
    await opening
    assert.deepEqual(sent.map(m=>m.method),['initialize','initialized','account/read',method])
  }
})

test('ACP and Codex only mark explicit prompt rejections before any native activity as undelivered',async t=>{
  for (const [Session,code,message,active,notSent] of [
    [AcpSession,-32000,'Authentication required',false,true],
    [AcpSession,-32002,'Session not found',false,true],
    [AcpSession,-32002,'Resource not found',false,false],
    [AcpSession,-32000,'Authentication required',true,false],
    [AcpSession,-32603,'Session not found',false,false],
    [CodexSession,-32602,'Invalid params',false,true],
    [CodexSession,-32602,'Invalid params',true,false],
    [CodexSession,-32600,'no rollout found for thread id known',false,false],
    [CodexSession,-32001,'Server overloaded; retry later.',false,true],
    [CodexSession,-32001,'other',false,false],
    [CodexSession,-32603,'Request timed out',false,false]
  ]) {
    const {session,ask,answer,send,sent} = wire(t,Session)
    session.id='known'
    const reply=assert.rejects(ask(),e=>!!e.notDispatched===notSent && !e.nativeInvalid)
    const acp=Session===AcpSession
    if (active) send(acp ?
      {method:'session/update',params:{sessionId:'known',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'开始'}}}} :
      {method:'turn/started',params:{threadId:'known',turn:{id:'a'}}})
    await answer(acp?'session/prompt':'turn/start',undefined,{code,message})
    await reply
    assert.equal(sent.length,1)
  }
})

test('ACP stops on a mismatched session or authentication failure without creating a new conversation', async t => {
  for (const [result,error,pattern] of [
    [ready,undefined,/编号/],
    [undefined,{code:-32000,message:'expired'},/订阅登录/],
    [undefined,{code:-32603,message:'failed'},/failed/]
  ]) {
    const {session,sent,answer} = wire(t)
    const opening = assert.rejects(session.open('gemini','/empty',previous),pattern)
    await answer('initialize',hello)
    await answer('session/load',result,error)
    await opening
    assert.deepEqual(sent.map(m => m.method),['initialize','session/load'])
  }
})

test('Gemini immediate steer keeps trailing text even after the initial prompt replies', async t => {
  const {session,sent,send,chunk,ask,seen} = wire(t)
  Object.assign(session,{id:'known',client:'gemini'})
  const reply = ask()
  assert.equal(session.canSteer(),true)
  chunk('first')
  const steer = session.steer('more')
  assert.deepEqual(sent[1].params,{sessionId:'known',prompt:[{type:'text',text:'more'}]})
  send({id:sent[0].id,result:done})
  await tick()
  assert.equal(session.canSteer(),false)
  chunk(' plus')
  send({id:sent[1].id,result:done})
  await steer
  assert.equal((await reply).text,'first plus')
  assert.deepEqual(seen,['first','first plus'])
})

test('Grok ACP is queue-only and cannot forward permission requests', async t => {
  const {session,sent,send,answer,ask} = wire(t)
  const opening = session.open('grok','/empty')
  await answer('initialize',hello)
  await answer('session/new',{sessionId:'grok-session',models:{currentModelId:'grok-1'}})
  await opening
  const reply = ask()
  assert.equal(session.canSteer(),false)
  await assert.rejects(session.steer('later'),/即时补话/)
  send({id:'permission',method:'session/request_permission',params:{ sessionId:session.id }})
  assert.equal(sent.at(-1).result.outcome.outcome,'cancelled')
  send({id:sent[2].id,result:done})
  await assert.rejects(reply,/工具/)
})

test('ACP cancellation drops subsequent text and sends one session-scoped notification', async t => {
  const {session,sent,send,chunk,ask,controller,seen} = wire(t)
  Object.assign(session,{id:'known',client:'gemini'})
  const reply = ask()
  controller.abort()
  chunk('stale')
  assert.equal(session.canSteer(),false)
  assert.deepEqual(sent[1],{jsonrpc:'2.0',method:'session/cancel',params:{ sessionId:'known' }})
  send({id:sent[0].id,result:done})
  await assert.rejects(reply,{name:'AbortError'})
  await assert.rejects(ask(),{name:'AbortError'})
  assert.deepEqual(seen,[])
  assert.equal(sent.length,2)
})

test('Codex accepts only an official ChatGPT login, no thread is started for an API key', async t => {
  const {session,sent,answer} = wire(t,CodexSession)
  const opening = assert.rejects(session.open('codex','/empty'),/ChatGPT/)
  await answer('initialize',{})
  await answer('account/read',{account:{type:'apiKey'}})
  await opening
  assert.deepEqual(sent.map(x=>x.method),['initialize','initialized','account/read'])
})

test('Codex resumes by ID with no history, filters stale data, and steers only its own turn', async t => {
  const {session,sent,send,answer,ask,seen} = wire(t,CodexSession)
  const opening = session.open('codex','/empty',{id:'x'})
  await answer('initialize',{})
  await answer('account/read',{account:{type:'chatgpt'}})
  assert.equal(sent.at(-1).params.threadId,'x')
  assert.equal(sent.at(-1).params.excludeTurns,true)
  assert.equal(sent.at(-1).params.sandbox,'read-only')
  await answer('thread/resume',{thread:{id:'x'},model:'gpt'})
  await opening
  const reply = ask()
  const event = (method,params) => send({method,params:{threadId:'x',...params}})
  event('turn/started',{turn:{id:'stale'}})
  event('item/agentMessage/delta',{turnId:'stale',itemId:'a',delta:'old'})
  event('item/agentMessage/delta',{turnId:'b',threadId:'y',itemId:'a',delta:'other'})
  event('turn/completed',{turn:{id:'stale',status:'completed'}})
  event('item/agentMessage/delta',{turnId:'b',itemId:'a',delta:'real'})
  assert.equal(session.canSteer(),false)
  await answer('turn/start',{turn:{id:'b'}})
  assert.equal(session.canSteer(),true)
  const steer = session.steer('more')
  assert.equal(sent.at(-1).params.expectedTurnId,'b')
  await answer('turn/steer',{turnId:'b'})
  await steer
  event('thread/tokenUsage/updated',{turnId:'b',tokenUsage:{total:{totalTokens:700},last:{
    totalTokens:64,inputTokens:40,outputTokens:24,cachedInputTokens:12
  }}})
  event('item/completed',{turnId:'b',item:{type:'agentMessage',id:'a',text:'real result'}})
  event('item/agentMessage/delta',{turnId:'b',itemId:'a',delta:'late duplicate'})
  event('turn/completed',{turn:{id:'b',status:'completed',items:[{type:'agentMessage',text:'final result'}]}})
  assert.deepEqual(await reply,{text:'final result',tokens:64,input:40,output:24,cached:12})
  assert.deepEqual(seen,['real','real result','final result'])
})

test('Codex cancellation before turn/start acknowledges interrupts only the confirmed turn', async t => {
  const {session,sent,send,answer,ask,controller,seen} = wire(t,CodexSession)
  session.id = 'x'
  const activities = []
  const reply = ask(e=>activities.push(e))
  send({method:'item/completed',params:{threadId:'x',turnId:'correct',item:{type:'contextCompaction',id:'c'}}})
  controller.abort()
  send({method:'turn/started',params:{threadId:'x',turn:{id:'stale'}}})
  assert.equal(sent.length,1)
  await answer('turn/start',{turn:{id:'correct'}})
  assert.deepEqual(sent.at(-1).params,{threadId:'x',turnId:'correct'})
  assert.equal(session.canSteer(),false)
  await answer('turn/interrupt',{})
  send({method:'turn/completed',params:{threadId:'x',turn:{id:'correct',status:'interrupted'}}})
  await assert.rejects(reply,{name:'AbortError'})
  assert.deepEqual(seen,[])
  assert.deepEqual(activities,[])
})

test('Codex declines a native tool proposal and discards an apparently successful reply', async t => {
  const {session,sent,send,answer,ask} = wire(t,CodexSession)
  session.id = 'x'
  const activities = []
  const reply = ask(e=>activities.push(e))
  await answer('turn/start',{turn:{id:'t'}})
  send({id:120,method:'item/commandExecution/requestApproval',params:{threadId:'x',turnId:'t'}})
  assert.deepEqual(sent.at(-1),{id:120,result:{decision:'decline'}})
  send({method:'item/completed',params:{threadId:'x',turnId:'t',item:{type:'commandExecution',id:'cmd'}}})
  send({method:'turn/completed',params:{threadId:'x',turn:{id:'t',status:'completed'}}})
  await assert.rejects(reply,/工具/)
  assert.deepEqual(activities,[])
})

test('Transport masks credentials, never retries unknown results and handles disconnect without noisy errors', async t => {
  const {session,sent,send,child} = wire(t,Peer)
  const auth = session.rpc('initialize',{})
  send({id:1,error:{code:-32603,message:'u@example.com Bearer abcdefg api_key=supersecret'}})
  await assert.rejects(auth,e => !/example|abcdefg|supersecret/.test(e.message))
  await assert.rejects(session.rpc('session/prompt',{},5),/待核实/)
  send({id:2,result:done})
  assert.equal(sent.length,2)
  assert.equal(session.pending.size,0)
  const pending = session.rpc('initialize',{})
  child.stdout.emit('error',new Error('broken'))
  await assert.rejects(pending,/broken/)
  session.close()
  assert.deepEqual(usageOf({inputTokens:0,outputTokens:-1,totalTokens:'12'}),{tokens:null,input:0,output:null,cached:null})
})

test('Unknown clients and cancelled requests cannot launch native processes', async () => {
  assert.equal(binary('constructor'),null)
  assert.equal(binary('not-installed-client'),null)
  await assert.rejects(openOfficial('codex',null,undefined,null,AbortSignal.abort()),{name:'AbortError'})
})

test('Codex rejects a client that overrides isolation or restores the wrong identity before any prompt', async t => {
  for (const unsafe of [
    {sandbox:{type:'workspaceWrite'}}, {sandbox:{type:'readOnly',networkAccess:true}},
    {cwd:'/another'}, {modelProvider:'other'}, {thread:{id:'somebody-else'}}
  ]) {
    const {session,sent,answer} = wire(t,CodexSession)
    const opening = assert.rejects(session.open('codex','/empty',{id:'known'}),/编号|沙箱/)
    await answer('initialize',{})
    await answer('account/read',{account:{type:'chatgpt'}})
    await answer('thread/resume',{thread:{id:'known'}, ...unsafe})
    await opening
    assert.equal(session.id,undefined)
    assert.equal(sent.some(m => m.method === 'turn/start'),false)
  }
})

test('Codex progress is visible but cannot become a final project instruction', async t => {
  const {session,send,answer,ask,seen} = wire(t,CodexSession)
  session.id = 'x'
  const reply = ask()
  await answer('turn/start',{turn:{id:'active'}})
  const item = {type:'agentMessage',id:'a',phase:'commentary',text:'checking'}
  send({method:'item/completed',params:{threadId:'x',turnId:'active',item}})
  send({method:'turn/completed',params:{threadId:'x',turn:{id:'active',status:'completed',items:[item]}}})
  assert.equal((await reply).text,'')
  assert.deepEqual(seen,['checking'])
  const fast = ask()
  await answer('turn/start',{turn:{id:'next',status:'completed',items:[
    {type:'agentMessage',id:'f',phase:'final_answer',text:'done'}
  ]}})
  assert.equal((await fast).text,'done')
})

test('Codex replies to temporary permission and legacy requests with no grants', async t => {
  const {sent,send} = wire(t,CodexSession)
  send({id:101,method:'item/permissions/requestApproval',params:{threadId:'x',turnId:'active'}})
  send({id:102,method:'applyPatchApproval',params:{}})
  assert.deepEqual(sent,[{id:101,result:{permissions:{},scope:'turn'}},{id:102,result:{decision:'abort'}}])
})

test('A missing ACP result does not count as a steering acknowledgment', async t => {
  const {session,send,ask} = wire(t)
  Object.assign(session,{id:'known',client:'gemini'})
  const reply = ask()
  const steer = session.steer('more')
  send({id:2})
  await assert.rejects(steer,/缺少结果/)
  send({id:1,result:done})
  await assert.rejects(reply,/缺少结果/)
})

test('An ACP resume with a different reported model needs confirmation', async t => {
  const {session,answer,sent} = wire(t)
  const opening = assert.rejects(session.open('gemini','/empty',previous),/确认订阅模型/)
  await answer('initialize',hello)
  await answer('session/load',{configOptions:[{id:'model',currentValue:'other'}]})
  await opening
  assert.deepEqual(sent.map(m=>m.method),['initialize','session/load'])
})

test('Codex leaves its current thread via unsubscribe and EOF before shutdown, never stealing a writer',async t => {
  const {session,child,answer,sent} = wire(t,CodexSession)
  session.id='ours'
  child.stdin.once('finish',()=>child.emit('close',0))
  const stopped = session.release()
  await answer('thread/unsubscribe',{status:'unsubscribed'})
  await stopped
  assert.equal(child.stdin.writableEnded,true)
  assert.deepEqual(sent.map(m=>[m.method,m.params]),[['thread/unsubscribe',{threadId:'ours'}]])
})

test('A busy Codex thread is kept intact. No fallback thread, prompt or lock mutation is attempted',async t=>{
  const {session,answer,sent} = wire(t,CodexSession)
  const result=assert.rejects(session.open('codex','/empty',{id:'ours'}),error =>
    error.busyThread === 'ours' && error.writerBusy === true && /原会话仍被占用/.test(error.message))
  await answer('initialize',{})
  await answer('account/read',{account:{type:'chatgpt'}})
  await answer('thread/resume',undefined,{code:-32600,message:'thread ours already has an active writer'})
  await result
  assert.deepEqual(sent.map(m=>m.method),['initialize','initialized','account/read','thread/resume'])
})

function codexWire(t) {
  const wireClient = wire(t,CodexSession)
  wireClient.session.id = 'ours'
  const event = (method,params={}) => wireClient.send({method,params:{threadId:'ours',turnId:'a',...params}})
  const item = (id,phase,text,type='item/completed') => event(type,{item:{type:'agentMessage',id,phase,text}})
  const delta = (itemId,delta) => event('item/agentMessage/delta',{itemId,delta})
  const finish = (items=[],status='completed') => event('turn/completed',{turnId:undefined,turn:{id:'a',status,items}})
  return {...wireClient,event,item,delta,finish}
}

test('Codex reports public completed items once per turn, including early items and terminal snapshots',async t=>{
  const {ask,answer,event,item,delta,finish} = codexWire(t)
  const activities = []
  const collect = e=>activities.push(e)
  const reply = ask(collect)
  const progress = {type:'agentMessage',id:'p',phase:'commentary',text:'已开始'}
  const compact = {type:'contextCompaction',id:'c'}
  const final = {type:'agentMessage',id:'f',phase:'final_answer',text:'结论'}
  event('item/completed',{threadId:'other',item:{...progress,text:'其他会话'}})
  event('item/completed',{turnId:'old',item:{...compact,id:'stale'}})
  item('p','commentary','','item/started')
  delta('p','已')
  event('item/completed',{item:progress})
  event('item/completed',{item:compact})
  event('item/completed',{item:progress})
  assert.deepEqual(activities,[])
  await answer('turn/start',{turn:{id:'a'}})
  const first = {kind:'progress',id:'p',phase:'commentary',text:'已开始'}
  assert.deepEqual(activities,[first,{kind:'compacted',id:'c'}])
  item('v','partial_answer','待确认')
  assert.deepEqual(activities.at(-1),{kind:'progress',id:'v',phase:'partial_answer',text:'待确认'})
  finish([progress,compact,{...progress,id:'s',text:'正在收尾'},{...compact,id:'z'},final])
  item('late','commentary','过期')
  assert.equal((await reply).text,'结论')
  assert.deepEqual(activities.slice(3),[{...first,id:'s',text:'正在收尾'},{kind:'compacted',id:'z'}])
  const next = ask(collect)
  await answer('turn/start',{turn:{id:'b',status:'completed',items:[progress,final]}})
  assert.equal((await next).text,'结论')
  assert.deepEqual(activities.slice(5),[first])
})

test('Codex activity requires explicit public phase, nonempty text and item id on the completion itself',async t=>{
  const {ask,answer,event,item,delta,finish} = codexWire(t)
  const activities = []
  const reply = ask(e=>activities.push(e))
  await answer('turn/start',{turn:{id:'a'}})
  event('thread/compacted',{id:'legacy'})
  event('item/started',{item:{type:'contextCompaction',id:'c'}})
  event('item/completed',{item:{type:'reasoning',id:'r'}})
  item('p','commentary','开始','item/started')
  delta('p','片段')
  item('p',undefined,'缺少阶段')
  item('unmarked',null,'旧版')
  item('empty','commentary','   ')
  for (const id of [undefined,' ',42]) {
    item(id,'partial_answer','缺少编号')
    event('item/completed',{item:{type:'contextCompaction',id}})
  }
  finish([{type:'agentMessage',id:'f',phase:'final_answer',text:'完成'}])
  assert.equal((await reply).text,'完成')
  assert.deepEqual(activities,[])
})

test('Codex keeps a completed final answer when its matching terminal snapshot is blank',async t=>{
  const {ask,answer,item,finish,seen} = codexWire(t)
  const reply = ask()
  item('f','final_answer','保留正式答复')
  finish([{type:'agentMessage',id:'f',phase:'final_answer',text:''}])
  await answer('turn/start',{turn:{id:'a'}})
  assert.equal((await reply).text,'保留正式答复')
  assert.deepEqual(seen,['保留正式答复'])
})

test('Codex reports only a valid native model context window for the current turn and never infers usage',async t=>{
  const {ask,answer,event,finish} = codexWire(t)
  const reply = ask()
  event('thread/tokenUsage/updated',{tokenUsage:{modelContextWindow:131072,last:{totalTokens:6}}})
  event('thread/tokenUsage/updated',{threadId:'other',tokenUsage:{modelContextWindow:64}})
  event('thread/tokenUsage/updated',{turnId:'old',tokenUsage:{modelContextWindow:128}})
  await answer('turn/start',{turn:{id:'a'}})
  event('thread/tokenUsage/updated',{tokenUsage:{last:{totalTokens:8}}})
  finish()
  assert.deepEqual(await reply,{text:'',tokens:8,cached:null,input:null,output:null,contextWindow:131072})
  for (const [i,modelContextWindow] of [undefined,null,0,-1,1.5,2**53,'8192',8192].entries()) {
    const next = ask()
    const id = 'next-' + i
    event('thread/tokenUsage/updated',{turnId:id,tokenUsage:{modelContextWindow}})
    await answer('turn/start',{turn:{id,status:'completed',items:[]}})
    const expected = {text:'',tokens:null,cached:null,input:null,output:null}
    if (modelContextWindow === 8192) expected.contextWindow = 8192
    assert.deepEqual(await next,expected)
  }
})

test('Codex shows commentary and cumulative deltas once, keeping the final answer when progress arrives last',async t=>{
  const {session,ask,answer,seen,item,delta,finish} = codexWire(t)
  const reply = ask()
  item('p','commentary','','item/started')
  delta('p','正在')
  delta('p','检查')
  item('p','commentary','正在检查')
  item('p','commentary','正在检查')
  item('f','final_answer','可交付')
  await answer('turn/start',{turn:{id:'a'}})
  assert.equal(session.canSteer(),true)
  item('late','commentary','最后的状态')
  delta('p','过期片段')
  finish([{type:'agentMessage',id:'late',phase:'commentary',text:'最后的状态'}])
  assert.equal(session.canSteer(),false)
  assert.equal((await reply).text,'可交付')
  assert.deepEqual(seen,['正在','正在检查','可交付','最后的状态'])
})

test('Codex does not promote an untagged completion of a commentary item, partial output or bare delta',async t=>{
  const {ask,answer,item,delta,seen,finish} = codexWire(t)
  const reply = ask()
  await answer('turn/start',{turn:{id:'a'}})
  item('c','commentary','','item/started')
  delta('c','工作中')
  item('c',undefined,'工作中')
  item('p','partial_answer','尚未完成')
  delta('x','未收全')
  finish()
  assert.equal((await reply).text,'')
  assert.deepEqual(seen,['工作中','尚未完成','未收全'])
})

test('Codex gives the explicit terminal answer priority over untagged text, suppressing duplicate terminal events',async t=>{
  const {ask,answer,delta,item,seen,finish} = codexWire(t)
  const reply = ask()
  await answer('turn/start',{turn:{id:'a'}})
  item('f','final_answer','','item/started')
  delta('f','文')
  delta('f','文')
  item('f','final_answer','文文')
  finish([{type:'agentMessage',id:'f',phase:'final_answer',text:'文文'},
    {type:'agentMessage',id:'old',text:'旧片段'}])
  finish([{type:'agentMessage',id:'f',phase:'final_answer',text:'重复结束'}])
  assert.equal((await reply).text,'文文')
  assert.deepEqual(seen,['文','文文'])
})

test('Codex early usage belongs to its own turn only. No totals, stale usage or other thread activity leak through',async t=>{
  const {ask,answer,seen,event,item,finish} = codexWire(t)
  const reply = ask()
  const last = {totalTokens:26,inputTokens:20,outputTokens:6,cachedInputTokens:0}
  event('thread/tokenUsage/updated',{tokenUsage:{total:{totalTokens:500},last}})
  event('thread/tokenUsage/updated',{threadId:'other',tokenUsage:{last:{totalTokens:200}}})
  event('thread/tokenUsage/updated',{turnId:'old',tokenUsage:{last:{totalTokens:300}}})
  event('item/completed',{threadId:'other',item:{id:'x',type:'agentMessage',phase:'final_answer',text:'其他线程'}})
  event('item/started',{threadId:'other',item:{type:'commandExecution'}})
  event('turn/completed',{turnId:'a',turn:{id:'stale',status:'failed'}})
  item('f','final_answer','本轮')
  finish()
  await answer('turn/start',{turn:{id:'a'}})
  assert.deepEqual(await reply,{text:'本轮',tokens:26,cached:0,input:20,output:6})
  assert.deepEqual(seen,['本轮'])
  const next = ask()
  await answer('turn/start',{turn:{id:'b'}})
  event('thread/tokenUsage/updated',{tokenUsage:{last}})
  event('thread/tokenUsage/updated',{turnId:'b',tokenUsage:{total:{totalTokens:800}}})
  event('turn/completed',{turnId:'b',turn:{id:'b',status:'completed',items:[
    {type:'agentMessage',phase:'final_answer',text:'下一轮'}
  ]}})
  assert.deepEqual(await next,{text:'下一轮',tokens:null,cached:null,input:null,output:null})
})

test('Codex ignores non-message notifications, suppresses late updates after interrupt and never returns a stopped result',async t=>{
  const {session,ask,answer,controller,seen,event,item,finish,sent} = codexWire(t)
  const activities = []
  const reply = ask(e=>activities.push(e))
  event('item/reasoning/summaryTextDelta',{itemId:'ignored'})
  event('item/started',{item:{type:'reasoning',id:'ignored'}})
  assert.equal(session.turn.early.length,0)
  await answer('turn/start',{turn:{id:'a'}})
  item('progress','commentary','已开始')
  controller.abort()
  await answer('turn/interrupt',{})
  event('item/completed',{item:{type:'contextCompaction',id:'late'}})
  item('p','commentary','过期')
  item('f','final_answer','停止后的输出')
  finish([],'interrupted')
  await assert.rejects(reply,{name:'AbortError'})
  assert.deepEqual(seen,['已开始'])
  assert.deepEqual(activities,[{kind:'progress',id:'progress',phase:'commentary',text:'已开始'}])
  assert.deepEqual(sent.map(m=>m.method),['turn/start','turn/interrupt'])
  assert.deepEqual(sent.at(-1).params,{threadId:'ours',turnId:'a'})
})

test('Codex deduplicates legacy complete snapshots and uses only an explicitly final stream when items are omitted',async t=>{
  const {ask,answer,seen,item,delta,finish} = codexWire(t)
  const legacy = ask()
  await answer('turn/start',{turn:{id:'a'}})
  item('f',undefined,'旧版完整答复')
  finish([{type:'agentMessage',text:'旧版完整答复'}])
  assert.equal((await legacy).text,'旧版完整答复')
  assert.deepEqual(seen,['旧版完整答复'])
  const typed = ask()
  await answer('turn/start',{turn:{id:'a'}})
  item('part','final_answer','','item/started')
  delta('part','明确的结论')
  item('p','commentary','最后的进度')
  finish()
  assert.equal((await typed).text,'明确的结论')
  assert.deepEqual(seen,['旧版完整答复','明确的结论','最后的进度'])
})

test('Codex writer-busy annotation only applies to a requested resume, never thread/start or unrelated failures',async t=>{
  for (const resume of [false,true]) {
    const {session,answer,sent} = wire(t,CodexSession)
    const opening = assert.rejects(session.open('codex','/empty',resume ? {id:'ours'} : undefined),
      e => e.busyThread === undefined)
    await answer('initialize',{})
    await answer('account/read',{account:{type:'chatgpt'}})
    const method = resume ? 'thread/resume':'thread/start'
    await answer(method,undefined,{code:-32600,message:resume ? 'unavailable' : 'thread other already has an active writer'})
    await opening
    assert.deepEqual(sent.map(m=>m.method),['initialize','initialized','account/read',method])
    assert.equal(session.id,undefined)
  }
})

const modelRow = (model,efforts=['medium']) => ({
  model,id:'catalog-'+model,displayName:'Model '+model,hidden:false,inputModalities:['text'],
  supportedReasoningEfforts:efforts.map(reasoningEffort=>({reasoningEffort,description:'ignored'})),
  defaultReasoningEffort:efforts[0],isDefault:model==='m1'
})
const acpOptions = (current='gemini-1',effort='low') => ({configOptions:[
  {id:'model-select',category:'model',type:'select',currentValue:current,options:[
    {options:[{value:'gemini-1',name:'Gemini One'},{value:'gemini-2',name:'Gemini Two'}]},
    {value:'grok-1',name:'Grok One'}
  ]},
  {id:'level-'+current,category:'thought_level',type:'select',currentValue:effort,
    options:(current==='gemini-1'?['low']:['low','high']).map(value=>({value,name:value}))},
  {id:'not-effort',category:'speed',type:'select',currentValue:'fast',options:[{value:'fast'}]}
]})

test('Codex lists only visible text models and applies validated model and effort choices to the same thread',async t=>{
  const {session,ask,answer,sent} = codexWire(t)
  session.modelId='m1'
  const reply = ask(null,{model:'m2',effort:'high'})
  assert.equal(session.canSteer(),false)
  assert.deepEqual(sent.at(-1).params,{modelProvider:'openai',includeHidden:false})
  await answer('model/list',{data:[modelRow('m1'),{...modelRow('secret'),hidden:true}],nextCursor:'more'})
  assert.equal(sent.at(-1).params.cursor,'more')
  await answer('model/list',{data:[modelRow('m2',['low','high']),{...modelRow('visual'),inputModalities:['image']}]})
  assert.deepEqual(sent.at(-1).params,{threadId:'ours',input:[{type:'text',text:'request'}],model:'m2',effort:'high'})
  await answer('turn/start',{turn:{id:'a',status:'completed'}})
  await reply
  assert.equal(session.id,'ours')
  assert.equal(session.modelId,'m2')
  const options=await session.options()
  assert.deepEqual(options.models.map(m=>m.id),['m1','m2'])
  assert.deepEqual(options.models[1],{id:'m2',name:'Model m2',defaultEffort:'low',
    efforts:[{id:'low',name:'low'},{id:'high',name:'high'}]})
  assert.equal(options.model,'m2')
  assert.equal(options.effort,'high')
  options.models[0].efforts.push({id:'fake',name:'fake'})
  for (const choices of [{model:'m1',effort:'fake'},{model:'secret'},{model:23},{effort:'medium'},{model:'m2\n'}])
    await assert.rejects(ask(null,choices),e=>e.notDispatched && !e.nativeInvalid)
  const next=ask(null,{effort:'low'})
  await tick()
  assert.deepEqual(sent.at(-1).params,{threadId:'ours',input:[{type:'text',text:'request'}],effort:'low'})
  await answer('turn/start',{turn:{id:'b',status:'completed'}})
  await next
  assert.equal(session.effort,'low')
  assert.deepEqual(sent.map(m=>m.method),['model/list','model/list','turn/start','turn/start'])
})

test('Codex abort during model discovery dispatches no prompt or interrupt, malformed pagination never sends',async t=>{
  for (const abort of [true,false]) {
    const {ask,controller,answer,sent}=codexWire(t)
    const reply=assert.rejects(ask(null,{model:'m1'}),abort?{name:'AbortError'}:/分页/)
    if (abort) controller.abort()
    else for (let i=0;i<2;i++) await answer('model/list',{data:[modelRow('m1')],nextCursor:'repeated'})
    await reply
    assert.ok(sent.every(m=>m.method==='model/list'))
  }
})

test('Codex read-only discovery projects safe model fields, without inferring quota from percentages',async t=>{
  for (const [allowed,status] of [[false,'quota-reached'],[true,'available'],[null,'available']]) {
    const {session,answer,sent}=wire(t,CodexSession)
    const probe=session.probe()
    await answer('initialize',{})
    await answer('account/read',{account:{type:'chatgpt',name:'private-account'}})
    await answer('model/list',{data:[modelRow('m1')]})
    await answer('account/rateLimits/read',{ordinaryUsageAllowed:allowed,accountId:'private-account',
      rateLimits:{primary:{usedPercent:100}}})
    const options=await probe
    assert.equal(options.status,status)
    assert.equal(options.model,'m1')
    assert.ok(!JSON.stringify(options).includes('private-account'))
    assert.deepEqual(sent.map(m=>m.method),['initialize','initialized','account/read','model/list','account/rateLimits/read'])
    assert.deepEqual(sent[2].params,{refreshToken:false})
    assert.deepEqual(sent[4].params,{excludeResetCreditDetails:true})
  }
})

test('Codex prompt failure diagnoses explicit usage and login codes without claiming an unsent turn',async t=>{
  for (const [info,status] of [['usageLimitExceeded','quota-reached'],['unauthorized','login-required'],
    ['contextWindowExceeded','unknown'],['internalServerError','unknown']]) {
    const {ask,answer,event}=codexWire(t)
    const failure=assert.rejects(ask(),e=>{
      const diagnostic=clientDiagnostic(e)
      return !e.notDispatched && !e.nativeInvalid && diagnostic.status===status &&
        !JSON.stringify(diagnostic).includes('private')
    })
    await answer('turn/start',{turn:{id:'a'}})
    event('turn/completed',{turn:{id:'a',status:'failed',error:{message:'private',codexErrorInfo:info}}})
    await failure
  }
})

test('Codex rejects a non-steerable turn only on explicit pre-start evidence, not on an ambiguous RPC',async t=>{
  for (const [turnKind,started,rejected] of [['review',false,true],['compact',true,false],['unknown',false,false]]) {
    const {ask,answer,event}=codexWire(t)
    const reply=assert.rejects(ask(),e=>!!e.notDispatched===rejected && !e.nativeInvalid)
    if (started) event('item/agentMessage/delta',{itemId:'output',delta:'开始'})
    await answer('turn/start',undefined,{code:-32600,message:'rejected',
      data:{codexErrorInfo:{activeTurnNotSteerable:{turnKind}}}})
    await reply
  }
})

test('ACP option probes respect advertised capabilities, never create a conversation or disclose account metadata',async t=>{
  for (const [client,state,status,expected] of [
    ['gemini',null,'unknown',[]],['grok','unauthenticated','login-required',[]],
    ['gemini','authenticated','available',['gemini-1','gemini-2']],['grok','future','unknown',['grok-1']]
  ]) {
    const {session,answer,sent}=wire(t)
    const probe=session.probe(client,'/empty')
    const agentCapabilities=state?{auth:{status:{}},sessionCapabilities:{options:{}}}:{}
    await answer('initialize',{protocolVersion:1,agentCapabilities})
    if (state) await answer('auth/status',{state,accounts:[{label:'private-account'}]})
    if (expected.length) {
      assert.deepEqual(sent.at(-1).params,{cwd:'/empty'})
      await answer('session/options',acpOptions())
    }
    const options=await probe
    assert.equal(options.status,status)
    assert.deepEqual(options.models.map(m=>m.id),expected)
    assert.ok(!JSON.stringify(options).includes('private-account'))
    assert.ok(sent.every(m=>['initialize','auth/status','session/options'].includes(m.method)))
  }
})

test('ACP changes a model first, then uses only the new confirmed effort selector on that same session',async t=>{
  const {session,ask,answer,sent,chunk,send}=wire(t)
  const open=session.open('gemini','/empty',previous)
  await answer('initialize',hello)
  await answer('session/load',acpOptions())
  await open
  const before=await session.options()
  assert.equal(before.effort,'low')
  assert.deepEqual(before.models.map(m=>m.efforts.map(e=>e.id)),[['low'],[]])
  assert.throws(()=>validateSelection(before,{model:'gemini-2',effort:'high'}),/档位/)
  for (const choices of [{model:'grok-1'},{effort:'fast'}]) await assert.rejects(ask(null,choices),{notDispatched:true})
  const reply=ask(null,{model:'gemini-2',effort:'high'})
  await tick()
  assert.equal(session.canSteer(),false)
  assert.deepEqual(sent.at(-1).params,{sessionId:'known',configId:'model-select',value:'gemini-2'})
  await answer('session/set_config_option',acpOptions('gemini-2'))
  assert.deepEqual(sent.at(-1).params,{sessionId:'known',configId:'level-gemini-2',value:'high'})
  await answer('session/set_config_option',acpOptions('gemini-2','high'))
  assert.equal(session.canSteer(),true)
  assert.deepEqual(sent.at(-1).params,{sessionId:'known',prompt:[{type:'text',text:'request'}]})
  chunk('完成')
  await answer('session/prompt',done)
  assert.equal((await reply).text,'完成')
  assert.equal(session.modelId,'gemini-2')
  assert.equal(session.effort,'high')
  const update=sessionId=>send({method:'session/update',params:{sessionId,
    update:{sessionUpdate:'config_option_update',...acpOptions()}}})
  update('other')
  assert.equal(session.effort,'high')
  update('known')
  assert.equal(session.effort,'low')
  assert.equal(session.modelId,'gemini-1')
  assert.deepEqual(sent.map(m=>m.method),['initialize','session/load','session/set_config_option',
    'session/set_config_option','session/prompt'])
})

test('ACP never dispatches when the selected model was unconfirmed or the legacy client has no picker',async t=>{
  for (const client of ['gemini','grok']) {
    const {session,ask,answer,sent}=wire(t)
    const open=session.open(client,'/empty')
    await answer('initialize',hello)
    await answer('session/new',{sessionId:'new',...(client==='gemini'?acpOptions():{})})
    await open
    const failure=assert.rejects(ask(null,{model:client+'-2'}),e=>e.notDispatched && /模型/.test(e.message))
    if (client==='gemini') await answer('session/set_config_option',acpOptions())
    await failure
    assert.ok(sent.every(m=>m.method!=='session/prompt'))
    assert.equal(session.id,'new')
  }
})

test('ACP legacy model picker stays on the registered session and an unadvertised default cannot be selected',async t=>{
  for (const listed of [false,true]) {
    const {session,ask,answer,sent}=wire(t)
    const open=session.open('grok','/empty')
    await answer('initialize',hello)
    const models={currentModelId:'grok-1'}
    if (listed) models.availableModels=['grok-1','grok-2'].map(modelId=>({modelId,name:modelId}))
    await answer('session/new',{sessionId:'same',models})
    await open
    if (!listed) {
      assert.deepEqual((await session.options()).models,[])
      await assert.rejects(ask(null,{model:'grok-2'}),{notDispatched:true})
    }
    const reply=ask(null,listed?{model:'grok-2'}:{})
    if (listed) {
      await tick()
      assert.deepEqual(sent.at(-1).params,{sessionId:'same',modelId:'grok-2'})
      await answer('session/set_model',{})
    }
    await answer('session/prompt',done)
    await reply
    assert.equal(session.id,'same')
    assert.equal(session.modelId,listed?'grok-2':'grok-1')
    assert.equal(sent.filter(m=>m.method==='session/new').length,1)
  }
})

test('ACP blocks a changed subscription family even when the next prompt leaves model selection empty',async t=>{
  const {session,ask,answer,sent,send}=wire(t)
  const open=session.open('gemini','/empty')
  await answer('initialize',hello)
  await answer('session/new',{sessionId:'same',...acpOptions()})
  await open
  send({method:'session/update',params:{sessionId:'same',
    update:{sessionUpdate:'config_option_update',...acpOptions('grok-1')}}})
  await assert.rejects(ask(),{notDispatched:true})
  assert.deepEqual(sent.map(m=>m.method),['initialize','session/new'])
})

test('ACP and Codex selection and diagnostic helpers only expose explicitly supported values',async()=>{
  assert.deepEqual(validateSelection(null,{model:'',effort:null}),{})
  assert.deepEqual(validateSelection({models:[{id:'a',efforts:[]}]},{model:'a',other:'x'}),{model:'a'})
  assert.equal(clientDiagnostic({nativeInvalid:true}).status,'invalid')
  assert.equal(clientDiagnostic({busyThread:'native-id'}).status,'busy')
  assert.equal(clientDiagnostic(new Error('authentication guess')).status,'unknown')
  assert.equal((await clientOptions('local')).status,'available')
  await assert.rejects(clientOptions('codex',null,AbortSignal.abort()),{name:'AbortError'})
})

const grokState={currentModelId:'default',availableModels:[
  {modelId:'default',name:'Grok auto'},{modelId:'third',name:'Grok'},
  {modelId:'grok-4.7',name:'Grok 4.7',_meta:{totalContextTokens:128000,reasoningEfforts:[
    {id:'hi',value:'high',default:true},{id:'low',value:'low'}]}},
  {modelId:'grok-4.6',name:'Grok 4.6',_meta:{supportsReasoningEffort:false}}]}
const grokHello={...hello,_meta:{modelState:grokState}}

test('Grok 探测只用官方模型目录，排除自动路由、其他厂商和账号字段，不新建会话',async t=>{
  for (const empty of [false,true]){
    const {session,answer,sent}=wire(t)
    const pick=session.probe('grok','/empty')
    await answer('initialize',empty?{...hello,_meta:{modelState:{availableModels:[{modelId:'default'}]}}}:grokHello)
    if(empty)await answer('_x.ai/models/list',{result:{...grokState,private:'sensitive'}})
    const options=await pick
    assert.deepEqual(options.models.map(m=>m.id),['grok-4.7','grok-4.6'])
    assert.equal(options.model,'grok-4.7')
    assert.equal(options.effort,'hi')
    assert.equal(options.models[0].contextWindow,128000)
    assert.deepEqual(options.models[1].efforts,[])
    assert.doesNotMatch(JSON.stringify(options),/sensitive/)
    assert.ok(sent.every(m=>!m.method.startsWith('session/')))
  }
})

test('Grok 默认模型需要明确选择，兼容两种官方参数，只有拒绝恢复时才能同编号 load',async t=>{
  const {session,answer,ask,sent,chunk}=wire(t)
  const open=session.open('grok','/empty',{id:'fixed',modelId:'grok-4.7'})
  await answer('initialize',{...grokHello,agentCapabilities:{loadSession:true,sessionCapabilities:{resume:{}}}})
  await answer('session/resume',undefined,{code:-32602,message:'unsupported'})
  assert.deepEqual(sent.at(-1).params._meta,{autoMode:false,yoloMode:false})
  assert.equal(sent.at(-1).params.sessionId,'fixed')
  const options=model=>({configOptions:[{id:'model',currentValue:model,
    options:grokState.availableModels.map(o=>({value:o.modelId,name:o.name}))}]})
  await answer('session/load',options('default'))
  await answer('session/set_config_option',undefined,{code:-32602,message:'expected select'})
  assert.deepEqual(sent.at(-1).params.value,{value:'grok-4.7'})
  await answer('session/set_config_option',options('grok-4.7'))
  await open
  const turn=ask()
  chunk('ok')
  await answer('session/prompt',{...done,_meta:{usage:{inputTokens:8,outputTokens:2}}})
  assert.equal((await turn).tokens,10)
  assert.equal(sent.filter(m=>m.method==='session/prompt').length,1)
  assert.ok(sent.slice(1).every(m=>m.params.sessionId==='fixed'))
})

test('Grok 回放、其他提示和重复通知不计入可见输出或用量，缺失不记为零',async t=>{
  const {session,answer,send,ask}=wire(t)
  const open=session.open('grok','/empty')
  await answer('initialize',grokHello)
  await answer('session/new',{sessionId:'g',models:{...grokState,currentModelId:'grok-4.7'}})
  await open
  const notify=(update,method='session/update',id='p',replay=false)=>
    send({method,params:{sessionId:'g',_meta:{isReplay:replay,promptId:id},update}})
  const text={sessionUpdate:'agent_message_chunk',content:{type:'text',text:'hello'}}
  for(const terminal of [{},{_meta:{usage:{inputTokens:20,outputTokens:2,totalTokens:22,cachedReadTokens:9}}},
    {_meta:{usage:{usageIsIncomplete:true}}}]){
    const turn=ask()
    notify(text,'session/update','old',true)
    notify(text)
    notify(text,'session/update','other')
    notify(text,'_x.ai/session/update')
    notify({sessionUpdate:'usage_update',size:120000,used:32})
    for(const method of ['_x.ai/session/update','_x.ai/session_notification','session/update'])
      notify({sessionUpdate:'response_completed',response_id:'reply',usage:{
        input_tokens:3,output_tokens:4,cache_read_input_tokens:5,cache_creation_input_tokens:1}},method)
    await answer('session/prompt',{...done,...terminal})
    const result=await turn
    assert.equal(result.text,'hello')
    assert.equal(result.contextWindow,120000)
    assert.equal(result.contextUsed,32)
    assert.equal(result.tokens,terminal._meta?terminal._meta.usage.totalTokens??null:13)
    assert.equal(result.cached,terminal._meta?terminal._meta.usage.cachedReadTokens??null:5)
  }
  const failed=assert.rejects(ask(),{clientStatus:'quota-reached'})
  notify({sessionUpdate:'turn_completed',stop_reason:'rate_limit'},'_x.ai/session_notification')
  await answer('session/prompt',done)
  await failed
})

test('Grok 没有模型元数据时只请求目录，拒绝自动路由和重定向别名',async t=>{
  const {session,answer,sent}=wire(t)
  const pick=session.probe('grok','/empty')
  await answer('initialize',hello)
  await answer('_x.ai/models/list',{currentModelId:'default',availableModels:[
    {modelId:'grok-auto'},{modelId:'grok-4.7-router'},{modelId:'default',name:'Grok 4.7'},{modelId:'grok-4.7'}
  ]})
  const options=await pick
  assert.deepEqual(options.models.map(m=>m.id),['grok-4.7'])
  assert.deepEqual(sent.map(m=>m.method),['initialize','_x.ai/models/list'])
})

test('Grok 临时错误和送达不明不重试，错误不显露登录信息或本机地址',async t=>{
  const secret='sensitive-marker'
  for(const code of [-32603,-32003]){
    const {session,answer,ask,sent}=wire(t)
    const open=session.open('grok','/empty')
    await answer('initialize',grokHello)
    await answer('session/new',{sessionId:'g',models:{...grokState,currentModelId:'grok-4.7'}})
    await open
    const fault=assert.rejects(ask(),e=>!e.notDispatched&&!e.message.includes(secret)&&
      (code!==-32003||e.clientStatus==='quota-reached'))
    await answer('session/prompt',undefined,{code,message:'Transport error '+secret+' /Users/somebody/path',
      data:{private:secret}})
    await fault
    assert.equal(sent.filter(m=>m.method==='session/prompt').length,1)
  }
  const {session,answer,sent}=wire(t)
  const connect=assert.rejects(session.open('grok','/empty',{id:'saved',modelId:'grok-4.7'}),
    error=>error.code===-32603 && !error.message.includes(secret))
  await answer('initialize',{...grokHello,agentCapabilities:{loadSession:true,sessionCapabilities:{resume:{}}}})
  await answer('session/resume',undefined,{code:-32603,message:'background service '+secret})
  await connect
  assert.deepEqual(sent.map(m=>m.method),['initialize','session/resume'])
})
test('Grok 缺少回复编号或出现冲突的镜像统计时，除非有终态总额否则不猜用量',async t=>{
  const {session,answer,ask,send}=wire(t)
  const open=session.open('grok','/empty')
  await answer('initialize',grokHello)
  await answer('session/new',{sessionId:'g',models:{...grokState,currentModelId:'grok-4.7'}})
  await open
  for(const id of ['mirror',undefined]){
    const turn=ask()
    for(const [key,n] of [['mirror',2],[id,3]])send({method:'_x.ai/session_notification',params:{sessionId:'g',
      update:{sessionUpdate:'response_completed',response_id:key,usage:{input_tokens:n,output_tokens:2}}}})
    await answer('session/prompt',done)
    assert.equal((await turn).tokens,null)
  }
})

const synthetic={account:{type:'chatgpt',email:'example@invalid.local'}}
function reuseWire(t){
  const w=wire(t,CodexSession)
  const profile={cwd:'/empty',sqlite:'/next/only'}
  w.session.owner={account:{config:'/independent'},existingProfile:profile,identity:codexIdentity(synthetic)}
  const handshake=async()=>{
    await w.answer('initialize',{codexHome:codexHome()})
    await w.answer('config/read',{config:{model_provider:'openai',sqlite_home:profile.sqlite,features:{plugins:false}}})
    await w.answer('account/read',synthetic)
    assert.equal(w.sent.at(-1).method,'thread/start')
    assert.equal(w.sent.at(-1).params.ephemeral,true)
    assert.equal(w.sent.at(-1).params.cwd,profile.cwd)
    assert.equal(w.sent.at(-1).params.approvalPolicy,'never')
  }
  const thread=(patch={})=>w.answer('thread/start',{thread:{id:'tmp-1',ephemeral:true,path:null,...patch},
    cwd:profile.cwd,modelProvider:'openai',sandbox:{type:'readOnly',networkAccess:false},approvalPolicy:'never'})
  return {...w,handshake,thread}
}

test('复用登录只用内存线程，两轮追问只建立一次，退出后不能恢复或列举个人历史',async t=>{
  const {session,ask,answer,handshake,thread,sent,send}=reuseWire(t)
  const open=session.open('codex','/empty')
  await handshake()
  await thread()
  await open
  const live=new TemporaryThreads()
  live.add(session)
  for(const id of ['1','2']){
    assert.equal(live.has('tmp-1'),true)
    const pending=ask()
    await answer('account/read',synthetic)
    assert.equal(sent.at(-1).params.threadId,'tmp-1')
    await answer('turn/start',{turn:{id,status:'completed',items:[{type:'agentMessage',text:'答复 '+id}]}})
    assert.equal((await pending).text,'答复 '+id)
  }
  send({method:'thread/closed',params:{threadId:'tmp-1'}})
  await tick()
  assert.equal(live.has('tmp-1'),false)
  assert.equal(sent.filter(x=>x.method==='thread/start').length,1)
  assert.equal(sent.filter(x=>x.method==='turn/start').length,2)
  assert.ok(!sent.some(x=>/^thread\/(read|list|resume|fork|inject_items)/.test(x.method)))
  assert.ok(sent.filter(x=>x.method==='account/read').every(x=>x.params.refreshToken===false))
  const next=reuseWire(t)
  await assert.rejects(next.session.open('codex','/empty',{id:'tmp-1'}),/临时线程已结束/)
  assert.deepEqual(next.sent,[])
})
test('Codex 未明确确认临时性或返回持久路径，一律在提示派发前中止',async t=>{
  for(const patch of [{ephemeral:false},{ephemeral:undefined},{path:'/private/history.jsonl'}]){
    const w=reuseWire(t)
    const pending=assert.rejects(w.session.open('codex','/empty'),/未确认临时线程/)
    await w.handshake()
    await w.thread(patch)
    await pending
    assert.equal(w.session.id,undefined)
    assert.equal(w.sent.some(x=>x.method==='turn/start'),false)
  }
})
test('临时登录的账号或私有 SQLite 目录变化时不发送问题',async t=>{
  const w=reuseWire(t)
  const open=w.session.open('codex','/empty')
  await w.handshake()
  await w.thread()
  await open
  const pending=assert.rejects(w.ask(),/登录已变化/)
  await w.answer('account/read',{account:{type:'chatgpt',email:'other@invalid.local'}})
  await pending
  assert.equal(w.sent.some(x=>x.method==='turn/start'),false)
  const next=reuseWire(t)
  const failure=assert.rejects(next.session.open('codex','/empty'),/无法核对/)
  await next.answer('initialize',{codexHome:codexHome()})
  await next.answer('config/read',{config:{model_provider:'openai',sqlite_home:'/other',features:{plugins:false}}})
  await failure
  assert.equal(next.sent.some(x=>x.method==='thread/start'),false)
})
