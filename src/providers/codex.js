import { join,sep } from 'node:path'
import {expired} from './codex-existing.js'
import { helloCodex,codexIdentity } from './login.js'
import { check } from '../common.js'
import { Peer, usageOf, clientError, promptError } from './peer.js'
import { codexCatalog, codexStatus, hasChoice, picker, statusOf, validateSelection } from './options.js'

const parts = (text,attachments=[]) => [{ type:'text', text },...attachments.map(a=>
  a.type==='image'?{type:'image',url:'data:'+a.mimeType+';base64,'+a.data}:a)]
const tools = new Set(['commandExecution','fileChange','mcpToolCall','dynamicToolCall','webSearch',
  'collabAgentToolCall','subAgentActivity','imageView','imageGeneration','hookPrompt','functionCallOutput','sleep'])
const phases = new Set(['commentary','partial_answer','final_answer'])

// Keep only displayable message fields, including while waiting for the
// turn/start acknowledgement. No native reasoning or tool payloads are queued.
function publicItem(item) {
  if (item?.type === 'contextCompaction') return {id:item.id,compacted:true}
  if (item?.type !== 'agentMessage') return
  const {id,phase} = item
  if (phase != null && !phases.has(phase)) return {id,hidden:true}
  return {id,phase,text:typeof item.text === 'string' ? item.text : undefined}
}
function activity(method,p) {
  if (method === 'item/agentMessage/delta' && p.itemId && typeof p.delta === 'string')
    return {kind:'delta',id:p.itemId,text:p.delta}
  if (method === 'item/started' || method === 'item/completed') {
    if (tools.has(p.item?.type)) return {kind:'tool'}
    const item = publicItem(p.item)
    if (item) return {kind:'message',item,complete:method === 'item/completed'}
  }
  if (method === 'thread/tokenUsage/updated' && p.tokenUsage) {
    const {last,modelContextWindow} = p.tokenUsage
    const usage = last ? usageOf(last) : {}
    if (Number.isSafeInteger(modelContextWindow) && modelContextWindow > 0) usage.contextWindow = modelContextWindow
    if (last || usage.contextWindow) return {kind:'usage',usage}
  }
  if (method === 'turn/completed') {
    const items = p.turn.items ?? []
    return {kind:'end',status:p.turn.status,tool:items.some(i => tools.has(i?.type)),
      clientStatus:codexStatus(p.turn.error?.codexErrorInfo),
      error:clientError(p.turn.error?.message || 'Codex 未正常完成'),items:items.map(publicItem).filter(Boolean)}
  }
}
function display(turn,part) {
  if (!part?.text || turn.signal.aborted || part.shown === part.text || turn.visible === part.text) return
  part.shown = part.text
  turn.visible = part.text
  turn.onText(part.text)
}
function report(turn,event) {
  if (!turn.onActivity || turn.signal.aborted || typeof event.id !== 'string' ||
    !event.id.trim() || turn.reported.has(event.id)) return
  turn.reported.add(event.id)
  turn.onActivity(event)
}
function ingest(turn,item,complete) {
  if (item.compacted) {
    if (complete) report(turn,{kind:'compacted',id:item.id})
    return
  }
  const part = turn.parts.get(item.id) ?? {text:''}
  if (item.id) turn.parts.set(item.id,part)
  if (item.hidden) part.hidden = true
  if (part.hidden) return
  if (item.phase != null) {
    part.phase = item.phase
    turn.phased = true
    if (part.phase === 'final_answer') turn.finalStream = part
  }
  if (!complete || item.text == null) return
  // A terminal snapshot may repeat the completed final with an empty body.
  if (turn.final === part && !item.text.trim() && part.text.trim()) return
  // Require the completed item itself to label public progress. Never infer
  // its phase from a delta or a previous item/started notification.
  if ((item.phase === 'commentary' || item.phase === 'partial_answer') && item.text.trim())
    report(turn,{kind:'progress',id:item.id,phase:item.phase,text:item.text})
  part.complete = true
  part.text = item.text
  if (part.phase === 'final_answer') turn.final = part
  else if (part.phase == null) turn.legacy = part
  return part
}

function applyActivity(turn,event) {
  if (turn.finished) return
  switch (event.kind) {
    case 'tool': turn.tool = true; break
    case 'usage': Object.assign(turn.usage,event.usage); break
    case 'delta': {
      const part = turn.parts.get(event.id) ?? {text:''}
      if (part.complete || part.hidden) break
      part.text += event.text
      turn.parts.set(event.id,part)
      display(turn,part)
      break
    }
    case 'message':
      display(turn,ingest(turn,event.item,event.complete))
      break
    case 'end': {
      turn.finished = true
      if (turn.tool || event.tool || event.status !== 'completed') {
        const error = new Error(turn.tool || event.tool ? '客户端尝试使用工具，已停止' : event.error)
        if (event.clientStatus) error.clientStatus = event.clientStatus
        turn.fail(error)
        return
      }
      // A terminal snapshot can be partial or absent. Progress arriving
      // after a final item must not erase the answer or be promoted itself.
      for (const item of event.items) ingest(turn,item,true)
      // Some older servers omit phases entirely. Only a completed message
      // can be used on those versions, never a loose delta.
      const candidate = turn.phased ? turn.final ?? turn.finalStream : turn.legacy
      const final = candidate && !candidate.hidden &&
        (!turn.phased || candidate.phase === 'final_answer') ? candidate : null
      display(turn,final)
      turn.done({text:final?.text ?? '', ...turn.usage})
    }
  }
}

export class CodexSession extends Peer {
  constructor(child,owner) { super(child, 'codex'); this.owner=owner }

  get temporary() { return Boolean(this.owner?.existingProfile) }
  async checkLogin(signal) {
    if(!this.temporary)return
    const result=await this.rpc('account/read',{refreshToken:false},15000,signal)
    check(codexIdentity(result)===this.owner.identity,'本机 Codex 登录已变化，请停用后重新确认。')
  }

  // Leave the server time to relinquish its native writer before a later
  // Runtime attaches to the same thread. Never take over another writer.
  async release() {
    this.retiring=true
    if (this.closed || this.error || this.turn || !this.id) return this.close()
    try {
      await this.rpc('thread/unsubscribe',{threadId:this.id},2000)
    } catch { /* EOF still lets the CLI shut down its own runtime. */ }
    if (this.closed || this.child.exitCode != null) return this.close()
    await new Promise(resolve => {
      const timer=setTimeout(() => { this.close(); resolve() },3500)
      this.child.once('close',()=>{clearTimeout(timer);resolve()})
      this.child.stdin.end()
    })
    this.close()
  }

  async initialize() {
    if (this.owner) {
      const {account,identity,signal}=this.owner
      const observed=await helloCodex(this,account,signal,this.owner.existingProfile)
      check(observed && observed===identity,'登录身份已变化，未发送。请核对 Codex 登录。')
      return
    }
    await this.rpc('initialize', { clientInfo:{ name:'uniai_next', title:'UniAI', version:'0.2.0' } })
    this.send({ method:'initialized' })
    const result = await this.rpc('account/read', { refreshToken:false })
    if (result?.account?.type !== 'chatgpt') throw Object.assign(
      new Error('请先在官方 Codex 客户端通过 ChatGPT 订阅登录'),{clientStatus:'login-required'})
  }
  async probe() {
    await this.initialize()
    const options = await this.options()
    try {
      const limits = await this.rpc('account/rateLimits/read',{excludeResetCreditDetails:true},5000)
      // A near-full bucket or reset time does not establish whether ordinary
      // subscription usage is currently allowed.
      if (limits?.ordinaryUsageAllowed === false) Object.assign(options,statusOf('quota-reached'))
    } catch (error) {
      if (error.clientStatus || this.error) throw error
      // Older versions can provide a model picker without a quota endpoint.
    }
    return options
  }
  async options(signal) {
    if (!this.catalog) {
      const rows = [], seen = new Set()
      let cursor
      do {
        const page = await this.rpc('model/list',{modelProvider:'openai',includeHidden:false,...(cursor?{cursor}:{})},
          15000,signal)
        check(Array.isArray(page?.data), '官方客户端未返回有效模型列表')
        rows.push(...page.data)
        cursor = page.nextCursor
        if (cursor != null) {
          check(typeof cursor==='string' && cursor && !seen.has(cursor) && seen.size<32,'官方模型列表分页异常')
          seen.add(cursor)
        }
      } while (cursor)
      this.catalog = codexCatalog(rows)
      // In the pinned schema the default modalities are text and image.
      this.imageModels=new Set(rows.filter(r=>r && !r.hidden && (r.inputModalities===undefined ||
        Array.isArray(r.inputModalities) && r.inputModalities.includes('image'))).map(r=>r.model??r.id))
    }
    return picker(this.catalog,this.modelId ?? this.catalog.current,this.effort)
  }
  async open(_client, cwd, previous) {
    check(!this.id, 'Codex 会话已建立')
    if(this.temporary && previous)throw Object.assign(new Error(expired),{notDispatched:true,nativeInvalid:true})
    await this.initialize()
    const options = { cwd, ...(this.temporary?{ephemeral:true}:{}), sandbox:'read-only', approvalPolicy:'never', modelProvider:'openai',
      developerInstructions:'Use only the content supplied by UniAI. Return text. Do not call shell, web, file, app, subagent, MCP or other tools.' }
    // Only resume an ID previously committed by the Runtime. Never list the
    // user's unrelated threads or request their history for a handoff.
    const resume = previous?.id
    check(!previous || (typeof resume === 'string' && resume.length), '缺少已登记的 Codex 会话编号')
    let data
    try {
      data = resume ?
        await this.rpc('thread/resume', { ...options, threadId:resume, excludeTurns:true }) :
        await this.rpc('thread/start', options)
    } catch (error) {
      if (resume && error.writerBusy) error.busyThread=resume
      throw error
    }
    check(data?.thread?.id && (!resume || data.thread.id === resume), 'Codex 会话编号不一致')
    check((!data.modelProvider || data.modelProvider === 'openai') &&
      (!data.sandbox || (data.sandbox.type === 'readOnly' && !data.sandbox.networkAccess)) &&
      (!data.cwd || data.cwd === cwd), 'Codex 返回的服务商、沙箱或工作目录不符合本次要求')
    if (this.owner) {
      const file=data.thread.path
      if(this.temporary) check(data.thread.ephemeral===true && file==null,
        'Codex 未确认临时线程，本条消息未发送。')
      else check(data.thread.ephemeral!==true,'Codex 未确认独立会话，未发送。')
      check(data.cwd===cwd && data.modelProvider==='openai' && data.sandbox?.type==='readOnly' &&
        !data.sandbox.networkAccess && data.approvalPolicy==='never' &&
        (!data.thread.cwd || data.thread.cwd===cwd) &&
        (!file || (file.startsWith(join(this.owner.account.config,'sessions')+sep) &&
          !file.includes('..'+sep) && file.endsWith(data.thread.id+'.jsonl'))),
        '官方返回的工作目录、权限或记录位置不符，未发送。')
    }
    this.id = data.thread.id
    this.model = data.model ?? 'Codex · 默认'
    this.modelId = data.model
    this.effort = data.reasoningEffort ?? undefined
    return this
  }

  onDenied(_method, params) {
    if (params?.threadId === this.id && params.turnId) {
      this.notify('item/started', { ...params, item:{ type:'dynamicToolCall' } })
    }
  }
  notify(method, p) {
    if(this.temporary && method==='thread/closed' && this.id && p?.threadId===this.id){
      this.abort(new Error(expired))
      this.close()
      return
    }
    const turn = this.turn
    if (!turn?.submitted || turn.finished || p?.threadId !== this.id) return
    if (p.turnId || p.turn?.id) turn.observed = true
    const id = method === 'turn/completed' ? p.turn?.id : p.turnId
    if (!id || (p.turnId && p.turnId !== id) || (turn.id && turn.id !== id)) return
    const event = activity(method,p)
    if (!event) return
    // The server can report events before the turn/start response. A stale
    // turn/started notification must never nominate the active turn.
    if (!turn.id) {
      check(turn.early.length < 4096, '启动回执前的事件数量异常')
      turn.early.push({id,event})
      return
    }
    applyActivity(turn,event)
  }
  async ask(text, { onText, signal, onActivity, model, effort, attachments=[] }) {
    signal.throwIfAborted()
    check(this.id && !this.turn, '会话未建立或正在执行')
    const turn = this.turn = { parts:new Map(), early:[], usage:usageOf(), reported:new Set(), onText, signal, onActivity }
    const end = Promise.withResolvers()
    turn.done = end.resolve
    turn.fail = end.reject
    end.promise.catch(() => {})
    this.onAbort = turn.fail
    const timer = setTimeout(() => turn.fail(new Error('Codex 超时，结果待核实')), 300000)
    const cancel = () => {
      if (!turn.submitted || turn.finished) return
      if (turn.id && !turn.interrupted) {
        turn.interrupted = true
        this.rpc('turn/interrupt', { threadId:this.id, turnId:turn.id }, 5000).catch(() => {})
      }
      turn.force ??= setTimeout(() => this.close(), 5000)
    }
    signal.addEventListener('abort', cancel, { once:true })
    try {
      const selected = hasChoice(model) || hasChoice(effort) ?
        validateSelection(await this.options(signal),{model,effort}) : {}
      if (attachments.some(a=>a.type==='image')) {
        try {
          await this.options(signal)
          const id=selected.model??this.modelId??this.catalog.current
          check(id && this.catalog.models.some(m=>m.id===id) && this.imageModels?.has(id),
            '当前 Codex 模型未确认图片输入。本次消息未发出，可放回草稿后更换模型或移除图片。')
        } catch(error) {error.notDispatched=true;throw error}
      }
      if(this.temporary){
        try {await this.checkLogin(signal)}
        catch(error){error.notDispatched=true;throw error}
      }
      signal.throwIfAborted()
      turn.submitted = true
      const result = await this.rpc('turn/start', { threadId:this.id, input:parts(text,attachments), ...selected })
      check(result?.turn?.id, 'Codex 未返回执行编号')
      turn.id = result.turn.id
      if (selected.model && selected.model!==this.modelId) {
        this.modelId = this.model = selected.model
        this.effort = undefined
      }
      if (selected.effort) this.effort = selected.effort
      for (const pending of turn.early) if (pending.id === turn.id) applyActivity(turn,pending.event)
      turn.early.length = 0
      if (['completed','failed','interrupted'].includes(result.turn.status))
        this.notify('turn/completed',{threadId:this.id,turn:result.turn})
      // Cancellation can race the turn/start acknowledgment.
      if (signal.aborted) cancel()
      const reply = await end.promise
      signal.throwIfAborted()
      return reply
    } catch (error) {
      signal.throwIfAborted()
      throw promptError(error,turn)
    } finally {
      clearTimeout(timer)
      clearTimeout(turn.force)
      signal.removeEventListener('abort', cancel)
      this.turn = this.onAbort = null
    }
  }
  canSteer() {
    return Boolean(this.turn?.id && !this.turn.finished && !this.turn.signal.aborted && !this.error)
  }
  async steer(text) {
    check(this.canSteer(), '当前会话不能即时补话')
    const expectedTurnId = this.turn.id
    if(this.temporary){
      await this.checkLogin(this.turn.signal)
      check(this.canSteer() && this.turn.id===expectedTurnId,'原轮次已经结束，本次补话未发送')
    }
    const result = await this.rpc('turn/steer', { threadId:this.id, expectedTurnId, input:parts(text) },
      120000,this.turn.signal)
    check(result?.turnId === expectedTurnId, '补话的执行编号不匹配')
  }
}
