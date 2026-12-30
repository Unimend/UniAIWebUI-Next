import { connectActor, ownsBinding } from './client-roots.js'
import { check, sha } from '../common.js'
import { LocalSession } from '../providers/local.js'
import { openOfficial } from '../providers/official.js'
import { markUnknown } from './handoff.js'
import { clientDiagnostic } from '../providers/official.js'
import { inspect, promptFor } from './context.js'
import { structured } from './plan.js'
import { activityLog } from './activity.js'
import { checkNativeInput } from './input.js'
import { promptAttachments } from './attachments.js'

const sessionKey = (b, actor) => actor === 'manager' ? actor : b.id + '/' + actor
const visibleText = text => typeof text==='string' && text.trim() && text.isWellFormed() && !text.includes('\0')
function noteInput(store,b,note) {
  const row = store.entry(note.id)
  check(row.thread === b.thread && row.batch === b.id && row.actor === note.actor && row.kind === 'note',
    '补话与当前项目、批次或角色不符')
  return row.input
}
export class Broker {
  constructor(store, open, enabled) {
    this.enabled=enabled
    this.injected=!!open
    this.store = store
    this.open = open ?? ((client, root, previous, project, signal,profile) => client === 'local' ?
      new LocalSession(previous) : store.subscriptions ?
        store.subscriptions.open(client,profile,previous,signal) : openOfficial(client, profile, previous, project, signal))
    this.connections = new Map()
    this.releasing = new Map()
    this.inflight = new Map()
  }
  async close() {
    for (const key of this.connections.keys()) this.drop(key)
    await Promise.allSettled([...this.releasing.values()])
  }
  drop(key) {
    const item = this.connections.get(key)
    if (!item) return
    clearTimeout(item.timer)
    this.connections.delete(key)
    if (!item.session.release) return item.session.close()
    const finished = item.session.release().catch(() => item.session.close()).finally(() => this.releasing.delete(key))
    this.releasing.set(key,finished)
  }

  isImmediate(b, id) {
    const current = this.inflight.get(b.id + '/' + id)
    return current?.session.canSteer() === true && !current.closing
  }

  steer(b, note) {
    const current = this.inflight.get(b.id + '/' + note.actor)
    if (!this.isImmediate(b, note.actor)) {
      note.status = 'queued'
      this.store.save(b,'queued',{ actor:note.actor })
      return
    }
    const message = noteInput(this.store,b,note)
    // The turn's immutable identity also names its client and native session.
    note.call = current.call
    try { current.verify() }
    catch {
      note.status='stopped'
      this.store.save(b,'steer-blocked',{id:note.id})
      return
    }
    const send = current.session.steer(message).then(() => {
      if (note.status !== 'sending') return
      note.status = 'delivered'
      this.store.save(b, 'delivered', { id:note.id })
    }, () => {
      if (note.status !== 'sending') return
      note.status = 'uncertain'
      this.store.save(b, 'steer-uncertain', { id:note.id })
    })
    current.pending.push(send)
  }

  async ask(context, task, stage, data) {
    const { b, thread:t, ws, signal } = context
    const actor = task?.id ?? 'manager'
    const client = task?.client ?? (stage === 'close' && b.reportClient ? b.reportClient : b.client)
    const initial=!task && ['manager','chat'].includes(stage)
    if (b.singleReply) check(initial && stage==='manager' && !b.managerCall &&
      t.practice && t.permission==='read' && !b.notes.length,'本次练习只允许管家回复一次')
    const otherReport=stage==='close' && client!==b.client
    // A collaborator may finish this delivery, never inherit the whole
    // manager history or replace an existing long-lived native binding.
    const who = otherReport?b.id+'/report':sessionKey(b,actor)
    const key = [t.id,who,client].join(':')
    const fresh=initial && b.route?.renew || otherReport
    const currentBinding=this.store.session(t.id,who,client)
    const old=fresh?undefined:currentBinding
    if (!task && !initial && !otherReport) {
      check(b.session && old?.id===b.session && ownsBinding(this.store,t,who,client,old),
        '管家原生会话已变化，不能将任务或收尾转交到另一个会话')
    }
    if (fresh || old?.invalid) this.drop(key)
    if (old?.invalid) throw new Error('原生会话不可用，请重新预览交接')
    const current = this.connections.get(key)
    if (current?.session.error || current && (current.session.id!==old?.id ||
      current.binding.nativeProof!==old?.nativeProof || !ownsBinding(this.store,t,who,client,old))) this.drop(key)
    if (this.releasing.has(key)) await this.releasing.get(key)
    signal.throwIfAborted()
    let item = this.connections.get(key)
    if (!item) {
      try { item = await connectActor(this,t,who,client,old,signal,currentBinding) }
      catch (error) {
        if (initial) {
          b.notDispatched=true
          b.diagnostic=clientDiagnostic(error)
          if (old && error.nativeInvalid && error.notDispatched)
            this.store.bind(t.id,who,client,{...old,invalid:true})
        }
        if (client==='codex' && old?.id && old.id===error.busyThread && (!b.route || b.route.mode==='native') &&
          !task && (stage==='manager'||stage==='chat') && !signal.aborted && !b.managerCall && !b.notes.length) {
          b.busy = { session:old.id,cursor:old.cursor,request:sha(this.store.entry(b.user).input),permission:t.permission }
          this.store.save(b,'resume-busy',{client,stage,dispatched:false})
        }
        throw error
      }
      if (signal.aborted) { item.session.close(); signal.throwIfAborted() }
      this.connections.set(key, item)
    }
    clearTimeout(item.timer)
    const { session } = item
    if (b.reopening && !task && (stage==='manager'||stage==='chat')) {
      if (session.id!==b.reopening) {
        this.drop(key)
        throw new Error('原会话编号不符，本条消息未发送')
      }
      delete b.reopening
    }
    if ((old?.id && session.id!==old.id) || (!old && (session.id===currentBinding?.id ||
      this.store.one("SELECT 1 FROM original WHERE kind='turn' AND json_extract(meta,'$.client')=? AND json_extract(meta,'$.session')=? LIMIT 1",client,session.id??'')))) {
      this.drop(key)
      if (initial) b.notDispatched=true
      throw new Error('客户端返回的会话编号不符，本条消息未发送')
    }
    check(session.id && ![...b.tasks, b.reviewer].some(j => j && j.id !== actor && j.session === session.id) &&
      (!task || session.id !== b.session), '角色必须使用独立会话')
    const handle = b.id + '/' + actor
    const turn = { session, pending:[], verify:item.verify }
    this.inflight.set(handle, turn)
    if (task) {
      check(!task.session || task.session === session.id, '原助手会话不可用，已停止自动返工')
      task.session = session.id
    }
    let authorized=t
    const grants=new Set(old?.grants)
    // A model can describe an intended note before validation. Give only
    // its own resuming manager the outcome for its last accepted turn.
    // A new native session gets solely the confirmed handoff instead.
    if (initial && stage==='manager' && old?.batch && old.id===session.id &&
        old.cursor && !context.transfer?.access && b.route?.mode==='native') {
      const previous=this.store.one("SELECT 1 FROM batches WHERE id=? AND thread=? AND state='done' AND json_extract(doc,'$.memory')='skipped' AND json_extract(doc,'$.answer')=?",old.batch,t.id,old.cursor)
      if(previous)data.previousMemory='上轮长期记忆未写入。可自行回查原文，再判断是否需要重新整理。'
    }
    if (initial && context.transfer?.access) {
      authorized={...t,access:context.transfer.access}
      if (context.transfer.packet) data.handoff=context.transfer.packet
    }
    if (stage==='close' && (otherReport || session.id!==b.session)) {
      const notes=b.notes.filter(n=>n.actor==='manager' && n.status==='delivered')
      if (notes.length) data.requestNotes=notes.map(n=>noteInput(this.store,b,n))
    }
    // Only the still-connected author already has the request and receipts.
    // Keep the usual context when reopening, delegating or retrying a report.
    if (stage==='close' && data.delivery && b.strategy==='manager' && client!=='local' &&
        !otherReport && !b.memoryRetry && current===item && old?.cursor===b.submission && session.id===b.session) {
      data={delivery:data.delivery,afterPass:data.afterPass,reviewed:data.reviewed,
        receipts:data.receipts.map(({id,record})=>({id,record}))}
    }
    let step = stage
    let request = data
    try {
      for (let n = 0; n < 10; n++) {
        signal.throwIfAborted()
        item.verify()
        const queued = b.notes.filter(note => note.actor === actor && note.status === 'queued')
        if (queued.length) request = { ...request, notes:queued.map(note => noteInput(this.store,b,note)) }
        // An ordinary independent Codex chat needs no project scaffolding.
        // On a provider switch the handoff is deliberately included once.
        const direct=client==='codex' && stage==='chat' && step==='chat' && !t.path && !request.handoff && !request.notes
        const compact=initial && stage==='manager' && step==='manager' &&
          Boolean(old && old.id===session.id && b.route?.mode==='native' && !request.handoff && ['gemini','codex','grok'].includes(client))
        const text = direct ? request.request : promptFor(step,request,{compact})
        // Original uploads are opt-in material for the first manager call.
        // Never append them to a tool continuation, an assistant or a retry
        // of a different batch. Store only a local reference in the turn.
        let attachments=[]
        try {
          if(initial && !n && b.attachmentProof) attachments=promptAttachments(this.store,b)
          if(client==='codex') checkNativeInput(text+attachments.map(f=>f.text??'').join(''))
        } catch(error) {
          if(initial && !n && !b.managerCall && b.attachmentProof) b.notDispatched=true
          throw error
        }
        const meta = { client, model:session.model, session:session.id, stage:step, attempt:task?.attempt ?? 1,
          ...(request.handoff?{handoff:true}:{}), inputVersion:task?.input, state:'streaming', tokens:null, visible:false,...(stage==='chat'?{independent:true}:{}) }
        if (attachments.length) meta.attachmentRecord=b.user
        const id = this.store.add(b, actor, 'turn', text, meta)
        turn.call = id
        for (const note of queued) Object.assign(note,{ status:'sending',call:id })
        if (initial) {
          b.managerCall=id
          if (b.route && !b.route.call) {
            b.route.call=id
            const bg=context.transfer?.access?.background
            if (bg && !bg.call) Object.assign(bg,{call:id,batch:b.id})
          }
        }
        if (task) task.call = id
        this.store.save(b,'dispatch',{ actor, id, stage:step,sourceSet:sha(JSON.stringify(b.sources)) })
        const started = performance.now()
        const activity=activityLog(this.store,b,actor,id,meta,signal)
        let flushed = 0
        let visible = ''
        let acceptingStream = true
        const onText = value => {
          if (signal.aborted || !acceptingStream || turn.call!==id) return
          visible = value
          if (performance.now() - flushed < 65) return
          this.store.change(id, activity.stream(value), meta)
          this.store.event(t.id,b.id,'delta',{ actor,id,size:value.length })
          flushed = performance.now()
        }
        let answer
        try {
          answer = await session.ask(text, { signal, step, data:request, onText, onActivity:activity.record,
            ...(attachments.length?{attachments}:{}),
            ...(!task && client===b.client?b.selection:{}) })
          meta.model=answer.model??session.model
          meta.modelId=session.modelId
          meta.effort=answer.effort??session.effort??(!task && client===b.client?b.selection?.effort:undefined)
          acceptingStream=false
          activity.stop()
          turn.closing = true
          await Promise.all(turn.pending)
          signal.throwIfAborted()
          check(visibleText(answer.text), '客户端未返回有效文本')
          check(!b.notes.some(note => note.actor === actor && note.status === 'uncertain'), '补话送达状态不明，已暂停核对')
        } catch (error) {
          acceptingStream=false
          activity.stop()
          for (const note of b.notes) {
            if (note.actor === actor && note.status === 'sending') note.status = 'uncertain'
          }
          // The provider may have finished before the steer acknowledgement
          // failed. Preserve its actual answer and cost as unaccepted evidence.
          const {text:raw,...usage}=answer ?? {}
          const received=visibleText(raw)
          this.store.change(id,received ? raw : activity.stream(visible),{ ...meta,...usage,
            state:signal.aborted ? 'stopped':'error',ms:Math.round(performance.now()-started),error:error.message })
          b.diagnostic=clientDiagnostic(error)
          if (initial) {
            const unsent=error.notDispatched && !visible && !received && !meta.lastProgress
            if (unsent && b.route?.call===id) {
              b.notDispatched=true
              if (old && error.nativeInvalid) this.store.bind(t.id,who,client,{...old,invalid:true})
            } else if (!unsent && !received && !signal.aborted) markUnknown(this.store,b,client,id)
          }
          throw error
        }
        for (const note of queued) note.status = 'delivered'
        const { text:raw, ...usage } = answer
        const parsed = stage==='chat' ? null : structured(raw)
        const query = parsed?.action === 'inspect' && t.path && task?.kind!=='gate'
        const summary = actor === 'manager' ? parsed?.answer ?? parsed?.summary : parsed?.summary
        Object.assign(meta,usage,{ ms:Math.round(performance.now()-started),state:'done',done:true,
          summary:typeof summary === 'string' ? (summary.length>1200?
            summary.slice(0,780).toWellFormed()+'…'+summary.slice(-400).toWellFormed():summary) : null })
        this.store.change(id, raw, meta)
        const sourceHash = sha(raw)
        if (task) task.sourceHash = sourceHash
        this.store.event(t.id,b.id,'receipt',{ actor,id,sourceHash })
        turn.closing = false
        this.store.save(b,'answered',{ actor,id })
        if (b.notes.some(note => note.actor === actor && note.status === 'queued')) {
          request = client === 'local' ? { ...data,handoff:undefined } : { reason:'补充要求在上次输出时排队，以补充后结果为准' }
          step = client === 'local' ? stage : 'supplement'
          continue
        }
        if (b.singleReply) check(!query && (!parsed?.action || parsed.action==='answer') && !parsed?.files,
          '只读练习到达单次调用上限，已保留本次回执。')
        if (!query) {
          const record = { id:session.id, ...item.binding, model:meta.model, modelId:session.modelId, effort:meta.effort, cursor:id,
            ...(!task?{grants:[...grants]}:{}) }
          // Validation runs in Run after ask() returns. A rejected first
          // response must not leave an unbound native session in the pool.
          if (!task && session.id !== old?.id) item.tentative = b.id
          // Requests for more material and tentative responses are not handoffs.
          // Commit the manager's cursor only after the plan has been validated.
          const accept = () => {
            item.verify()
            this.store.bind(t.id,who,client,record)
            item.committed?.()
            delete item.tentative
            if (task) return
            if (initial) {
              this.store.change(id,raw,{ ...meta, visible:true })
              if (b.route) b.route.accepted=true
              if (context.transfer?.access) {
                delete t.forceHandoff
                delete t.needsRenew
                t.access=context.transfer.access
                this.store.saveThread(t)
              }
            }
            if (otherReport) {
              t.forceHandoff=true
              this.store.saveThread(t)
            } else if (t.client !== client) {
              const before = t.client
              t.client = client
              this.store.saveThread(t)
              this.store.event(t.id,b.id,'switch',{ before,client,cursor:id })
            }
            if (stage === 'close') b.reportSession = session.id
            else b.session = session.id
          }
          if (task || stage === 'amend') accept()
          return { raw, parsed, id, accept }
        }
        item.verify()
        request = inspect(this.store,authorized,b,task,ws,parsed,stage,session.id)
        for (const m of request.memory??[]) grants.add(m.version)
        this.store.save(b, 'inspected', { actor, fields:Object.keys(request) })
        step = 'inspect'
      }
      throw new Error('本轮取材次数较多，请缩小范围后继续')
    } catch (error) {
      this.drop(key)
      throw error
    } finally {
      this.inflight.delete(handle)
      if (this.connections.has(key)) {
        item.timer = setTimeout(() => this.drop(key), task ? 120000 : 600000)
        item.timer.unref()
      }
    }
  }

  complete(b) {
    for (const [key,item] of this.connections) {
      if (item.tentative === b.id || key.startsWith(b.thread + ':' + b.id + '/')) this.drop(key)
    }
  }
}
