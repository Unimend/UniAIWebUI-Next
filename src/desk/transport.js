import { join } from 'node:path'
import { request } from 'node:http'
import { check } from '../common.js'
import {deskLayout} from './layout.js'
import { MAX_USER_INPUT_TEXT_CHARS } from './input.js'

// JSON.stringify escapes some controls as six ASCII bytes per scalar.
// Leave room for 36,000 editable handoff characters plus the envelope.
const bodyLimit = MAX_USER_INPUT_TEXT_CHARS * 6 + 300000

export const layout = Object.freeze(deskLayout(process.env))
export const {deskRoot,practiceRoot}=layout
export const socketPath = join(deskRoot, 'service.sock')
export class RuntimeRefusal extends Error {}
const unavailable = code => Object.assign(new Error('未收到完整的 Runtime 确认，操作结果待核对'),{ code,uncertain:true })
const utf8 = new TextDecoder('utf-8',{fatal:true})
const identifier = id => typeof id === 'string' && id.trim().length > 0

// A syntactically valid but incomplete receipt must not clear the browser's
// pending command key. Lookups also need a definitive accepted/not-found reply.
export function receipt(value, body) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.hasOwn(value,'error')) return false
  if (body?.op === 'send') return identifier(value.batch) && identifier(value.thread) &&
    (!body.thread || value.thread === body.thread)
  if (body?.op === 'stage-summary' || body?.op === 'stop-summary')
    return value.thread === body.thread && identifier(value.job) && (body.op==='stage-summary' || value.job === body.job)
  if (['project-run','cancel-tool','stop-preview'].includes(body?.op))
    return value.thread===body.thread && identifier(value.job) && (body.op==='project-run'||body.job===value.job)
  if (body?.op === 'memory-edit') return value.thread === body.thread && Number.isSafeInteger(value.version) &&
    (value.version===body.version || value.version===body.version+1)
  if (body?.batch) {
    if (value.batch !== body.batch) return false
    if (['note','edit-note','withdraw-note','steer-note'].includes(body.op)) return Number.isSafeInteger(value.note) && value.note > 0 && identifier(value.status)
    if (['approve','reject','finish'].includes(body.op)) return identifier(value.revision) && value.revision === body.revision
    return true
  }
  if (body?.thread) return value.thread === body.thread
  return identifier(value.thread) || identifier(value.batch)
}

function decode(payload,response,chunks) {
  const result = JSON.parse(utf8.decode(Buffer.concat(chunks)))
  check(response.complete === true && result && typeof result === 'object' &&
    !Array.isArray(result) && Object.keys(result).length === 1, 'Runtime 回执不完整')
  if (response.statusCode === 400 && typeof result.error === 'string' && result.error.trim())
    throw new RuntimeRefusal(result.error)
  check(response.statusCode === 200 && Object.hasOwn(result,'value'), 'Runtime 回执无效')
  const value = result.value
  if (payload?.op === 'command') check(receipt(value,payload.body), '命令回执不完整')
  if (payload?.op === 'lookup') check(value?.accepted === true ?
    Object.keys(value).length === 2 && receipt(value.result) :
    value?.accepted === false && Object.keys(value).length === 1, '命令核对回执无效')
  return value
}

export const socketRequest = (payload, socket = socketPath, connect = request) => new Promise((resolve,reject) => {
  let received = false
  const failed = error => reject(unavailable(error?.code))
  const client = connect({ socketPath:socket, method:'POST', path:'/rpc', agent:false }, response => {
    received = true
    let ended = false
    const chunks = []
    response.on('data', chunk => chunks.push(chunk))
    response.on('error',failed)
    response.once('aborted',failed)
    response.once('close', () => { if (!ended) failed() })
    response.on('end', () => {
      ended = true
      try { resolve(decode(payload,response,chunks)) }
      catch (error) { reject(error instanceof RuntimeRefusal ? error : unavailable()) }
    })
  })
  client.on('error',failed)
  client.once('close', () => { if (!received) failed() })
  client.setTimeout(190000, () => {
    reject(unavailable('ETIMEDOUT'))
    client.destroy()
  })
  client.end(JSON.stringify(payload))
})

// Only an explicit Runtime refusal is a known failure. Neither a network
// error nor a recovery attempt authorizes replaying a command.
export async function relay(res,payload,ensureRuntime,send = socketRequest) {
  try { return reply(res,await send(payload)) }
  catch (error) {
    if (error instanceof RuntimeRefusal) return reply(res,null,error)
    if (['ENOENT','ECONNREFUSED'].includes(error?.code)) {
      try {
        await ensureRuntime()
        if (payload?.op === 'state') return reply(res,await send(payload))
      } catch { /* Recovery is separate from the original request. */ }
    }
    return reply(res,null,unavailable(),503)
  }
}

export async function readBody(req) {
  const buffers = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    check(size <= bodyLimit, '消息超过本机传输上限，请分段发送')
    buffers.push(chunk)
  }
  return JSON.parse(utf8.decode(Buffer.concat(buffers)))
}

export function reply(res, value, error, status = error?.uncertain === true ? 503 : 400) {
  if (res.destroyed) return
  res.writeHead(error ? status : 200, { 'Content-Type':'application/json; charset=utf-8', 'Cache-Control':'no-store' })
  res.end(JSON.stringify(error ? { error:error.message?.slice(0,500) || '请求失败' } : { value }))
}

// Only a committed cursor goes over the stream. The journal and the normal
// state RPC retain every event, including those coalesced for a slow page.
export function streamCursors(res,subscribe) {
  if (res.destroyed) return
  res.writeHead(200,{ 'Content-Type':'text/event-stream; charset=utf-8',
    'Cache-Control':'no-store, no-transform','X-Accel-Buffering':'no',Connection:'keep-alive' })
  let closed = false, blocked = false, stalled = 0, latest = -1, sent = -1, unsubscribe
  const stop = () => {
    if (closed) return
    closed = true
    clearInterval(heartbeat)
    res.off('drain',drain)
    unsubscribe?.()
    if (!res.destroyed && !res.writableEnded) res.destroy()
  }
  const write = text => {
    try { blocked = !res.write(text) } catch { stop() }
  }
  const flush = () => {
    if (closed || blocked || sent === latest) return
    sent = latest
    write('id: ' + sent + '\ndata: ' + sent + '\n\n')
  }
  const drain = () => { blocked = false; stalled = 0; flush() }
  const heartbeat = setInterval(() => {
    if (!blocked) write(': alive\n\n')
    else if (++stalled >= 3) stop()
  },15000)
  heartbeat.unref()
  res.once('close',stop)
  res.once('error',stop)
  res.on('drain',drain)
  try {
    unsubscribe = subscribe(cursor => {
      if (!Number.isSafeInteger(cursor) || cursor < 0) return stop()
      latest = Math.max(latest,cursor)
      flush()
    },stop)
    if (closed) unsubscribe?.()
  } catch { stop() }
}

// A single private socket subscription serves all pages attached to this
// Web process. Losing it closes the notifications, never a Runtime task.
export function cursorRelay(socket = socketPath,connect = request) {
  const pages = new Set()
  let upstream, latest
  function disconnect(link) {
    if (upstream !== link) return
    upstream = undefined
    latest = undefined
    link.client?.destroy()
    const lost = [...pages]
    pages.clear()
    for (const page of lost) page.stop()
  }
  function open() {
    const link = upstream = {}
    const fail = () => disconnect(link)
    try {
      const client = link.client = connect({socketPath:socket,method:'GET',path:'/events',agent:false},res => {
        res.once('error',fail)
        res.once('aborted',fail)
        res.once('end',fail)
        res.once('close',fail)
        if (res.statusCode !== 200 || !res.headers['content-type']?.startsWith('text/event-stream')) return fail()
        let tail = ''
        res.on('data',chunk => {
          if (upstream !== link) return
          const frames = (tail + chunk.toString('latin1')).split('\n\n')
          tail = frames.pop()
          if (tail.length > 80) return fail()
          for (const frame of frames) {
            if (frame === ': alive') continue
            const match = /^id: (\d{1,16})\ndata: \1$/.exec(frame)
            if (!match || !Number.isSafeInteger(Number(match[1]))) return fail()
            const cursor = Number(match[1])
            if (latest !== undefined && cursor <= latest) continue
            latest = cursor
            for (const page of pages) page.notify(cursor)
          }
        })
      })
      client.once('error',fail)
      client.once('close',fail)
      client.setTimeout(40000,fail)
      client.end()
    } catch { fail() }
  }
  return (notify,stop) => {
    const page = {notify,stop}
    pages.add(page)
    if (!upstream) open()
    else if (latest !== undefined) notify(latest)
    return () => {
      pages.delete(page)
      if (!pages.size && upstream) disconnect(upstream)
    }
  }
}
