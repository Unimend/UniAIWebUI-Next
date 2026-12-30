import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Ledger } from '../../src/desk/ledger.js'
import { cursorRelay, readBody, streamCursors } from '../../src/desk/transport.js'
import { MAX_USER_INPUT_TEXT_CHARS } from '../../src/desk/input.js'
import { startLive } from '../../web/desk/live.js'

const frame = n => 'id: ' + n + '\ndata: ' + n + '\n\n'
const settle = () => new Promise(resolve => setImmediate(resolve))

test('HTTP 正文同时容纳最大消息和 36,000 个需转义的交接字符，保留总传输上限', async () => {
  const message = {text:'\u0001'.repeat(MAX_USER_INPUT_TEXT_CHARS),handoff:{text:'\u0002'.repeat(36000)}}
  const bytes = Buffer.from(JSON.stringify(message))
  const value = await readBody([bytes.subarray(0,50),bytes.subarray(50)])
  assert.equal(value.text.length,message.text.length)
  assert.equal(value.handoff.text,message.handoff.text)
  await assert.rejects(readBody([bytes,Buffer.alloc(300000)]),/传输上限/)
})

test('仅通知已提交的最高编号，回滚和重复命令不通知，多页事件仍有序且不重叠', async t => {
  const root = mkdtempSync(join(realpathSync(tmpdir()),'desk-live-'))
  let store
  t.after(() => { store?.close(); rmSync(root,{recursive:true,force:true}) })
  store = new Ledger(root)
  const seen = []
  const release = store.subscribe(n => seen.push(n))
  assert.throws(() => store.lock(() => {
    store.event('a',null,'rejected')
    throw new Error('回滚')
  }),/回滚/)
  await settle()
  assert.deepEqual(seen,[0])
  const issue = () => store.command('test-notify-once',{op:'sample'},() => {
    for (let i = 0; i < 1202; i++) store.event(i === 5 ? 'b':'a',null,'sample',{i})
    assert.deepEqual(seen,[0])
    return {thread:'a'}
  })
  issue()
  await settle()
  assert.equal(issue().replay,true)
  await settle()
  assert.deepEqual(seen,[0,1202])
  const rows = []
  while ((rows.at(-1)?.seq ?? 0) < seen.at(-1)) {
    const page = store.events('a',rows.at(-1)?.seq ?? 0,500)
    assert.ok(page.length)
    rows.push(...page)
  }
  assert.equal(rows.length,1201)
  assert.ok(rows.every((row,i) => row.thread === 'a' && row.seq > (rows[i-1]?.seq ?? 0)))
  release()
  store.subscribe(n => { if (n > 1202) throw new Error('断线') })
  store.event('a',null,'more')
  await settle()
  assert.deepEqual(seen,[0,1202])
  assert.equal(store.watchers.size,0)
})

function page(slow = false) {
  return Object.assign(new EventEmitter(),{
    slow, frames:[],
    writeHead(status,headers) { this.status = status; this.headers = headers },
    write(text) { this.frames.push(text); return !this.slow },
    destroy() { if (!this.destroyed) { this.destroyed = true; this.emit('close') } }
  })
}
function socket() {
  const calls = []
  const subscribe = cursorRelay('private-socket',(options,receive) => {
    const response = Object.assign(new EventEmitter(),{statusCode:200,headers:{'content-type':'text/event-stream'}})
    const client = Object.assign(new EventEmitter(),{
      options,response, setTimeout(ms,expire) { this.expire = expire }, end() { receive(response) },
      destroy() { this.destroyed = true; this.emit('close') },
      push(text) { response.emit('data',Buffer.from(text)) }
    })
    calls.push(client)
    return client
  })
  return {calls,subscribe}
}

test('多页共用一条订阅，慢端只留最新游标，旧编号、分片与心跳不重复触发', () => {
  const {calls,subscribe} = socket()
  const slow = page(true), fast = page()
  streamCursors(slow,subscribe)
  const link = calls[0]
  assert.equal(link.options.socketPath,'private-socket')
  assert.equal(link.options.path,'/events')
  for (const c of frame(7)) link.push(c)
  streamCursors(fast,subscribe)
  assert.equal(calls.length,1)
  assert.equal(slow.status,200)
  assert.match(slow.headers['Content-Type'],/^text\/event-stream/)
  link.push(': alive\n\n' + frame(7) + frame(3) + frame(10) + frame(12))
  assert.deepEqual(slow.frames,[frame(7)])
  assert.deepEqual(fast.frames,[7,10,12].map(frame))
  slow.slow = false
  slow.emit('drain')
  assert.deepEqual(slow.frames,[frame(7),frame(12)])
  fast.destroy()
  assert.ok(!link.destroyed)
  link.push(frame(13))
  assert.deepEqual(slow.frames,[7,12,13].map(frame))
  slow.destroy()
  assert.ok(link.destroyed)
  assert.equal(slow.listenerCount('drain'),0)
})

test('套接字超时或返回非编号内容，只切断通知，不透传任何正文或串到下一条连接', () => {
  for (const broken of [link => link.expire(),link => link.push('id: 2\ndata: 原文\n\n'),
    link => link.push('id: 2\ndata: 3\n\n'),link => link.push('x'.repeat(81))]) {
    const {calls,subscribe} = socket()
    const a = page(), b = page()
    streamCursors(a,subscribe)
    streamCursors(b,subscribe)
    const first = calls[0]
    first.push(frame(1))
    broken(first)
    assert.ok(a.destroyed && b.destroyed && first.destroyed)
    assert.deepEqual(a.frames,[frame(1)])
    const next = page()
    streamCursors(next,subscribe)
    first.push(frame(99))
    first.response.emit('close')
    calls[1].push(frame(2))
    assert.deepEqual(next.frames,[frame(2)])
    next.destroy()
  }
})

// Browser scheduling and bytes are controlled by this test. No global time
// patching, real network requests, models, or live workbench are involved.
class Browser extends EventTarget {
  doc = Object.assign(new EventTarget(),{hidden:false})
  streams = []
  timers = new Map()
  clock = 0
  sequence = 0
  setTimeout(fn,ms = 0) {
    const id = ++this.sequence
    this.timers.set(id,{fn,time:this.clock + ms})
    return id
  }
  clearTimeout(id) { this.timers.delete(id) }
  async advance(ms) {
    const until = this.clock + ms
    await settle()
    for (let i = 0; i < 250; i++) {
      const [id,next] = [...this.timers].sort((a,b) => a[1].time - b[1].time)[0] ?? []
      if (!next || next.time > until) { this.clock = until; return }
      this.clock = next.time
      this.timers.delete(id)
      next.fn()
      await settle()
    }
    assert.fail('页面出现无间隔重试')
  }
  fetch(url,options) {
    const signal = options.signal
    const streams = this.streams
    const body = new ReadableStream({start(controller) {
      signal.addEventListener('abort',() => controller.error(new Error('aborted')))
      streams.push({url,options,signal,push:text => controller.enqueue(Buffer.from(text)),end:() => controller.close()})
    }})
    return new Response(body,{headers:{'content-type':'text/event-stream; charset=utf-8'}})
  }
  start(t,options) {
    const stop = startLive({workspace:'b'.repeat(32),window:this,document:this.doc,...options})
    t.after(stop)
    return stop
  }
}

test('一页只发一个空订阅请求，通知只唤醒串行查询，按实际 cursor 翻页，不按 SSE 编号跳页', async t => {
  const win = new Browser()
  let cursor = 7, server = 7, gate, running = 0
  const calls = []
  win.start(t,{cursor:() => cursor,refresh:async force => {
    assert.equal(++running,1)
    calls.push([cursor,force])
    if (gate) await gate.promise
    cursor = Math.min(cursor + 500,server)
    running--
  }})
  const [stream] = win.streams
  assert.equal(stream.url,'/events')
  assert.equal(stream.options.mode,'same-origin')
  assert.equal(stream.options.method,'POST')
  assert.equal(stream.options.headers['X-UniAI-Desk'],'2')
  assert.equal(stream.options.headers['X-UniAI-Workspace'],'b'.repeat(32))
  assert.equal(stream.options.body,'{}')
  stream.push(frame(7))
  await win.advance(0)
  assert.deepEqual(calls,[])
  gate = Promise.withResolvers()
  for (const char of frame(1257)) stream.push(char)
  server = 1257
  await win.advance(100)
  server = 2004
  stream.push(frame(server) + frame(server) + frame(50))
  await win.advance(500)
  assert.deepEqual(calls,[[7,false]])
  gate.resolve()
  await win.advance(0)
  assert.deepEqual(calls,[[7,false],[507,false],[1007,false],[1507,false]])
  assert.equal(cursor,server)
  stream.push(': alive\n\n' + frame(2004))
  await win.advance(4800)
  assert.equal(calls.length,4)
  assert.equal(win.streams.length,1)
})

test('断线回退轮询，恢复时发现游标落后改用快照，缓存页面恢复不会叠加订阅', async t => {
  const win = new Browser()
  let cursor = 99, server = 99, pending = true, lookups = 0
  const calls = []
  const stop = win.start(t,{cursor:() => cursor,active:() => true,pending:() => pending,
    recover:() => { lookups++; pending = false },
    refresh:force => { calls.push(force); cursor = server }})
  const [first] = win.streams
  first.push(frame(cursor))
  await win.advance(0)
  assert.equal(lookups,1)
  first.end()
  await win.advance(0)
  server = 101
  await win.advance(500)
  assert.equal(cursor,101)
  await win.advance(1000)
  assert.equal(win.streams.length,2)
  server = 1
  win.streams[1].push(frame(server))
  await win.advance(80)
  assert.equal(cursor,1)
  assert.equal(calls.filter(Boolean).length,1)
  win.dispatchEvent(new Event('pagehide'))
  await win.advance(20000)
  assert.ok(win.streams[1].signal.aborted)
  assert.equal(win.timers.size,0)
  win.dispatchEvent(new Event('pageshow'))
  win.dispatchEvent(new Event('pageshow'))
  win.doc.dispatchEvent(new Event('visibilitychange'))
  assert.equal(win.streams.length,3)
  stop()
  await win.advance(0)
  assert.equal(win.timers.size,0)
})

test('查询暂时无进展时退避，异常编号和无心跳时重建通知，不触发任何业务命令', async t => {
  const win = new Browser()
  let cursor = 1, stalled = false, reads = 0
  win.start(t,{cursor:() => cursor,pending:() => { throw new Error('存储暂不可用') },
    refresh:() => { reads++; if (!stalled) cursor = 2 }})
  win.streams[0].push(frame(1))
  await win.advance(0)
  stalled = true
  win.streams[0].push(frame(3))
  await win.advance(100)
  const count = reads
  await win.advance(200)
  assert.equal(reads,count)
  win.streams[0].push('id: 5\ndata: error\n\n')
  await win.advance(1500)
  assert.ok(win.streams[0].signal.aborted)
  assert.equal(win.streams.length,2)
  win.streams[1].push(frame(2))
  await win.advance(40000)
  assert.ok(win.streams[1].signal.aborted)
  await win.advance(1500)
  assert.equal(win.streams.length,3)
  assert.ok(win.streams.every(row => row.url === '/events' && row.options.body === '{}'))
})

test('同游标重连重新核对快照，持续输出期间合并唤醒，慢查询不会挤占后续通知', async t => {
  const win = new Browser(), calls = []
  let server = 5, cursor = 5, hold
  win.start(t,{cursor:() => cursor,refresh:async force => {
    const captured = server
    calls.push(force)
    if (hold) await hold.promise
    cursor = captured
  }})
  win.streams[0].push(frame(5))
  await win.advance(0)
  win.streams[0].end()
  await win.advance(1500)
  calls.length = 0
  const stream = win.streams[1]
  stream.push(frame(5))
  await win.advance(70)
  assert.deepEqual(calls,[true])
  hold = Promise.withResolvers()
  stream.push(frame(++server))
  await win.advance(70)
  for (let i = 0; i < 80; i++) stream.push(frame(++server))
  await win.advance(300)
  hold.resolve()
  await win.advance(59)
  assert.deepEqual(calls,[true,false])
  await win.advance(1)
  assert.deepEqual(calls,[true,false,false])
  assert.equal(cursor,server)
})
