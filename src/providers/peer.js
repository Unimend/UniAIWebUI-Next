import { createInterface } from 'node:readline'
import { check } from '../common.js'
import { codexStatus } from './options.js'

// A protocol rejection is useful delivery evidence only before any native
// turn activity. Never forward the RPC's data object or retain its input.
const rejectedBeforeStart = Symbol('rejectedBeforeStart')
function rpcEvidence(dialect,{method,nativeId},{code,message,data}) {
  const codex = dialect === 'codex'
  const missingSession = !codex && code === -32002 && nativeId &&
    ((data?.sessionId === nativeId && /^(?:resource|session) not found$/i.test(message)) ||
      (data?.sessionId == null && /^session not found$/i.test(message)))
  const missingThread = codex && method === 'thread/resume' && code === -32600 && nativeId &&
    message === 'no rollout found for thread id ' + nativeId
  if (missingThread || (missingSession && ['session/resume','session/load'].includes(method)))
    return {nativeInvalid:true,notDispatched:true}
  if (method !== (codex ? 'turn/start' : 'session/prompt')) return {}
  // An ACP prompt can target an inactive connection. This does not prove
  // that the persisted session is missing. Codex overloads -32600 for many
  // application errors, so the code alone is insufficient there.
  const blocked = data?.codexErrorInfo?.activeTurnNotSteerable?.turnKind
  const rejected = code === -32601 || code === -32602 || (codex ?
    (code === -32001 && message === 'Server overloaded; retry later.') ||
      (code === -32600 && (blocked==='review' || blocked==='compact')) :
    code === -32600 || code === -32000 || missingSession)
  return rejected ? {[rejectedBeforeStart]:true} : {}
}
export function promptError(error,turn) {
  if (error?.[rejectedBeforeStart] && !turn.observed && !turn.id && !turn.steers?.length)
    error.notDispatched = true
  return error
}

// Persisting the native error verbatim can expose an account identifier,
// bearer token, or vendor URL with query-string credentials in the UI.
export function clientError(value) {
  if (/already has an active writer/i.test(String(value))) return '原会话仍被占用，已保留会话，请稍后再试。'
  return String(value ?? '客户端调用未成功').slice(0,2048)
    .replace(/(?:https?|file):\/\/[^\s"']+|\/(?:Users|private|var|tmp)\/[^\s"']+/gi,'[已隐藏]')
    .replace(/\b(?:Bearer|Basic)\s+\S+|[\w.+-]+@[\w.-]+/gi, '[已隐藏]')
    .replace(/\b(?:sk-|xai-|ya29\.|AIza)[a-zA-Z0-9_.-]{12,}/g, '[已隐藏]')
    .replace(/((?:api[_-]?key|access[_-]?token|refresh[_-]?token|token|password)["']?\s*[:=]\s*["']?)[^"'\s&,}]+/gi, '$1[已隐藏]')
    .replace(/[\x00-\x1F\x7F]/g, ' ').slice(0,240)
}

// Classify known Grok failures without storing provider payloads, account
// names, machine paths or a terminal's copy of the original prompt.
function grokFault(error){
  const detail=String(error.message??'').slice(0,2048).replace(/[_-]+/g,' ')
  if(error.code===-32000 || /sign in|not logged in|unauthenticated/i.test(detail))
    return {text:'请在工作台重新核对 Grok 独立授权。',status:'login-required'}
  if(error.code===-32003 || /rate limit|quota|usage limit|too many requests|out of credits|\b429\b/i.test(detail))
    return {text:'Grok 用量或速率受限，请在官方客户端核对套餐。',status:'quota-reached'}
  if(/requires? (?:a )?paid|subscription required|upgrade your (?:plan|subscription)/i.test(detail))
    return {text:'当前 Grok 授权未包含此模型。请检查订阅。',status:'unavailable'}
  if(/background service|socket|denied|not permitted/i.test(detail))
    return {text:'Grok 独立后台未能建立连接，已停止。',status:'unavailable'}
  return {text:'Grok 未完成本次请求，请检查会话和网络。'}
}

// Only JSON-RPC control and visible notifications pass this boundary.
// Tool RPCs are never forwarded to the project Runtime.
export class Peer {
  constructor(child, dialect = 'acp') {
    this.child = child
    this.dialect = dialect
    this.pending = new Map()
    this.seq = 0
    const fail = e => this.abort(new Error(clientError(e.message)))
    child.once('error', fail)
    child.stdin.on('error', fail)
    child.stdout.on('error', fail)
    // 'close' follows stdio drain. 'exit' can arrive before the final line.
    child.once('close', () => this.abort(new Error('官方客户端已退出，请检查登录与本机权限')))
    child.stderr.resume()
    this.lines = createInterface({ input: child.stdout })
    this.lines.on('error', fail)
    this.lines.once('close', () => this.abort(new Error('官方客户端已断开，请核对状态')))
    this.lines.on('line', line => {
      if (this.error || !line.trim()) return
      try { this.receive(JSON.parse(line)) }
      catch (e) { this.abort(e instanceof SyntaxError ? new Error('客户端返回了无法解析的协议消息') : e) }
    })
  }
  abort(error) {
    if (this.error) return
    this.error = error
    for (const req of this.pending.values()) req.reject(error)
    this.pending.clear()
    this.onAbort?.(error)
  }
  send(body) {
    check(!this.error, '客户端连接已关闭')
    const message = this.dialect === 'acp' ? { jsonrpc:'2.0', ...body } : body
    this.child.stdin.write(JSON.stringify(message) + '\n')
  }
  receive({ id, method, params, error, result }) {
    if (method && id != null) {
      if (method === 'session/request_permission') this.send({ id, result:{ outcome:{ outcome:'cancelled' } } })
      else if (method === 'item/permissions/requestApproval') this.send({ id, result:{ permissions:{}, scope:'turn' } })
      else if (method === 'applyPatchApproval' || method === 'execCommandApproval') this.send({ id, result:{ decision:'abort' } })
      else if (method.endsWith('/requestApproval')) this.send({ id, result:{ decision:'decline' } })
      else this.send({ id, error:{ code:-32601, message:'Client tools unavailable' } })
      this.onDenied?.(method, params)
      return
    }
    if (method) { this.notify?.(method, params); return }
    const req = this.pending.get(id)
    if (!req) return
    this.pending.delete(id)
    if (error && result !== undefined) return req.reject(new Error('客户端回执冲突，待核实'))
    if (error) {
      const issue=this.client==='grok'?grokFault(error):null
      const msg = this.dialect === 'acp' && error.code === -32000 ? '请先在官方客户端完成订阅登录' :
        issue?.text??clientError(error.message)
      const status = this.dialect === 'codex' ? codexStatus(error.data?.codexErrorInfo) :
        error.code === -32000 ? 'login-required' : issue?.status
      const busy = this.dialect==='codex' && error.code===-32600 &&
        /already has an active writer/i.test(String(error.message))
      req.reject(Object.assign(new Error(this.dialect.toUpperCase() + ' ' + error.code + ' ' + msg),
        {code:error.code,...(status?{clientStatus:status}:{}),...(busy?{writerBusy:true}:rpcEvidence(this.dialect,req,error))}))
    } else if (result === undefined) req.reject(new Error('客户端回执缺少结果，待核实'))
    else req.resolve(result)
  }
  async rpc(method, params, timeout = 120000, signal) {
    if (this.error) throw this.error
    signal?.throwIfAborted()
    const id = ++this.seq
    const cancel = () => this.pending.get(id)?.reject(signal.reason)
    let timer
    try {
      return await new Promise((resolve, reject) => {
        this.pending.set(id, { resolve, reject, method, nativeId:params?.threadId ?? params?.sessionId })
        signal?.addEventListener('abort', cancel, { once:true })
        timer = setTimeout(() => reject(new Error('客户端超时，结果待核实，禁止自动重发')), timeout)
        this.send({ id, method, params })
      })
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', cancel)
      this.pending.delete(id)
    }
  }
  close() {
    if (this.closed) return
    this.closed = true
    this.abort(new Error('客户端连接已关闭'))
    this.child.stdin.end()
    this.lines.close()
    this.child.kill()
  }
}

export function usageOf(usage) {
  const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null
  return {
    tokens:count(usage?.totalTokens), cached:count(usage?.cachedReadTokens ?? usage?.cachedInputTokens),
    input:count(usage?.inputTokens), output:count(usage?.outputTokens)
  }
}
