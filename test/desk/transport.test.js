import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { relay, reply, socketRequest } from '../../src/desk/transport.js'
import { createCommands } from '../../web/desk/commands.js'

const command = { op:'command',body:{op:'send',key:'synthetic-command',thread:'a',text:'测试'} }
const accepted = {thread:'a',batch:'b'}
const lookup = {op:'lookup',key:command.body.key}

// Drive Node's request/response event sequence entirely in memory.
function connection(action) {
  return (options,receive) => {
    assert.equal(options.socketPath,'mock-only')
    const req = new EventEmitter()
    req.setTimeout = (_,fire) => { req.expire = fire }
    req.destroy = () => { req.destroyed = true; req.emit('close') }
    req.end = body => {
      const response = (statusCode=200,complete=true) => {
        const res = Object.assign(new EventEmitter(),{statusCode,complete})
        receive(res)
        return res
      }
      const finish = (status,raw,complete) => {
        const res = response(status,complete)
        const bytes = Buffer.isBuffer(raw) ? raw : Buffer.from(raw)
        for (const byte of bytes) res.emit('data',Buffer.from([byte]))
        res.emit('end')
        res.emit('close')
        req.emit('close')
      }
      action({req,response,finish,payload:JSON.parse(body)})
    }
    return req
  }
}

const received = (status,body,complete=true) => ({finish}) => finish(status,JSON.stringify(body),complete)
const failed = code => ({req}) => req.emit('error',Object.assign(new Error('private path'),{code}))
function browser() {
  return {
    writeHead(status,headers) { this.status = status; this.headers = headers },
    end(raw) { this.body = JSON.parse(raw) }
  }
}
async function exchange(actions,payload=command,recovery) {
  const calls = []
  let restarts = 0
  const send = request => {
    calls.push(request)
    return socketRequest(request,'mock-only',connection(actions[calls.length-1]))
  }
  const res = browser()
  await relay(res,payload,async () => { restarts++; await recovery?.() },send)
  return { ...res,calls,restarts }
}
const unknown = res => {
  assert.equal(res.status,503)
  assert.match(res.body.error,/待核对/)
  assert.doesNotMatch(res.body.error,/private|secret/)
  assert.deepEqual(res.calls,[command])
}

test('只转发完整的成功回执和明确的 Runtime 拒绝，支持分片中文及 proof', async () => {
  for (const [payload,value] of [
    [command,accepted],[command,{...accepted,replay:true}],
    [lookup,{accepted:true,result:accepted}],[lookup,{accepted:false}],
    [{op:'proof',body:{id:'offline'}},{summary:'只读验收 ✅'}],
    [{op:'command',body:{op:'approve',batch:'b',revision:'rev'}},{batch:'b',revision:'rev'}],
    [{op:'command',body:{op:'note',batch:'b'}},{batch:'b',note:2,status:'queued'}],
    [{op:'command',body:{op:'open'}},{thread:'a'}]
  ]) {
    const res = await exchange([received(200,{value})],payload)
    assert.equal(res.status,200)
    assert.deepEqual(res.body,{value})
    assert.deepEqual(res.calls,[payload])
    assert.equal(res.headers['Cache-Control'],'no-store')
  }
  const denial = await exchange([received(400,{error:'版本不匹配'})])
  assert.equal(denial.status,400)
  assert.deepEqual(denial.body,{error:'版本不匹配'})
  assert.equal(denial.restarts,0)
})

test('超时并关闭后，即使迟到响应显示成功或拒绝，操作结果仍需查编号', async () => {
  for (const late of [received(400,{error:'拒绝'}),received(200,{value:accepted})]) {
    let socket
    const result = await exchange([args => {
      socket = args.req
      socket.expire()
      late(args)
    }])
    unknown(result)
    assert.equal(socket.destroyed,true)
  }
})

test('断连、传输异常、响应被截断时均为 503，不能把部分 400 看成明确拒绝', async () => {
  for (const action of [
    failed('ECONNRESET'),failed('EPIPE'),failed('ETIMEDOUT'),failed(),
    ({req}) => req.emit('close'),
    ({response}) => response().emit('error',new Error('private')),
    ({response}) => response().emit('aborted'),
    ({response}) => response().emit('close'),
    received(400,{error:'拒绝'},false),received(200,{value:accepted},false),
    received(500,{error:'secret'}),received(503,{error:'secret'})
  ]) unknown(await exchange([action]))
})

test('协议错误、无效 UTF-8 和缺字段不能清除已提交命令的待核对编号', async () => {
  for (const action of [
    ({finish}) => finish(400,'{"error":"secret'),
    ({finish}) => finish(400,Buffer.concat([Buffer.from('{"error":"'),Buffer.from([255]),Buffer.from('"}')])),
    received(400,{error:''}),received(400,{error:'拒绝',value:accepted}),
    received(400,{value:accepted}),received(200,{error:'secret'}),
    received(200,{}),received(200,null),received(200,{value:null}),
    received(200,{value:{thread:'a'}}),received(200,{value:{thread:'other',batch:'b'}})
  ]) unknown(await exchange([action]))
  for (const value of [{accepted:'yes'},{accepted:true},{accepted:false,result:accepted},{accepted:false,error:'failed'}])
    assert.equal((await exchange([received(200,{value})],lookup)).status,503)
  const approval = {op:'command',body:{op:'approve',batch:'b',revision:'rev'}}
  assert.equal((await exchange([received(200,{value:{batch:'b',revision:'stale'}})],approval)).status,503)
})

test('Runtime 恢复仅重读 state，其他命令保留编号，重启失败也不重发', async () => {
  for (const code of ['ENOENT','ECONNREFUSED']) {
    const res = await exchange([failed(code)])
    unknown(res)
    assert.equal(res.restarts,1)
    const recovered = await exchange([failed(code),received(200,{value:{cursor:123}})],{op:'state'})
    assert.equal(recovered.status,200)
    assert.equal(recovered.body.value.cursor,123)
    assert.deepEqual(recovered.calls,[{op:'state'},{op:'state'}])
    unknown(await exchange([failed(code)],command,() => { throw new Error('private') }))
    assert.equal((await exchange([failed(code),failed('ECONNRESET')],{op:'state'})).status,503)
  }
})

test('Runtime 已受理后的异常可明确标为待核对，普通校验失败仍为拒绝', () => {
  const result = browser()
  reply(result,null,Object.assign(new Error('已受理，待核对'),{uncertain:true}))
  assert.equal(result.status,503)
  reply(result,null,new Error('权限不足'))
  assert.equal(result.status,400)
})

test('浏览器队列经代理超时后保留原编号，刷新仅查受理结果，明确拒绝才清除', async () => {
  const saved = new Map()
  const storage = {
    getItem:key => saved.get(key) ?? null,
    setItem:(key,value) => saved.set(key,value),
    removeItem:key => saved.delete(key)
  }
  const sent = []
  async function api(payload,action) {
    const result = await exchange([action],payload)
    sent.push(...result.calls)
    if (result.status !== 200) throw Object.assign(new Error(result.body.error),{known:result.status === 400})
    return result.body.value
  }
  const page = action => createCommands({
    storage,
    send:body => api({op:'command',body},action),
    lookup:key => api({op:'lookup',key},received(200,{value:{accepted:true,result:accepted}}))
  })
  const body = {op:'send',thread:'a',text:'一次请求',client:'local'}
  const first = page(({req}) => req.expire())
  await assert.rejects(first.command(body),{uncertain:true})
  assert.equal(first.pendingKey(),sent[0].body.key)
  const next = page(received(400,{error:'已明确拒绝'}))
  assert.deepEqual((await next.recover()).result,accepted)
  assert.equal(next.pendingKey(),null)
  assert.deepEqual(sent.map(e => e.op),['command','lookup'])
  assert.equal(sent[1].key,sent[0].body.key)
  await assert.rejects(next.command({...body,text:'另一项请求'}),{known:true})
  assert.equal(next.pendingKey(),null)
})

test('阶段摘要、停止及项目记忆的受理回执须对应原任务和版本',async()=>{
  for (const [body,ok,wrong] of [
    [{op:'stage-summary'},{job:'new'},{}],
    [{op:'stop-summary',job:'running'},{job:'running'},{job:'other'}],
    [{op:'memory-edit',version:2},{version:3},{version:4}]
  ]) {
    const payload={op:'command',body:{thread:'a',...body}}
    const replyFor=result=>exchange([received(200,{value:{thread:'a',...result}})],payload)
    assert.equal((await replyFor(ok)).status,200)
    assert.equal((await replyFor(wrong)).status,503)
  }
})

