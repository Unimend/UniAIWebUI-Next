import { TaskPool } from './task-pool.js'
import {readyForApproval} from './auto-approval.js'
import { manage } from './manager-loop.js'
import { closeMemory, memoryVersion } from './project-memory.js'
import { accessOf, memoryAllowed, sealExchange,transcript } from './transcript.js'
import { check, sha } from '../common.js'
import { Workspace, checkSources } from '../executor/workspace.js'
import { verifyRoles } from '../executor/publish.js'
import { operationEvidence } from '../executor/approval-proof.js'
import { delivery, validateReport } from './delivery.js'
import { structured, buildPlan, valid, beginTask, assertAttempt, acceptTask, rework, concise, resultOf, shortReceipt } from './plan.js'

// The receipt shown to the user can be compact. A writer needs the actual
// check results for its own files, even when the reviewer called them OK.
function repairInstructions(store,b) {
  const {reviewer,proposal}=b
  const row=store.entry(reviewer.call)
  check(row.thread===b.thread && row.batch===b.id && row.actor===reviewer.id && row.kind==='turn' &&
    row.meta.state==='done' && row.meta.session===reviewer.session && row.meta.inputVersion===proposal.revision &&
    reviewer.input===proposal.revision && reviewer.sourceHash===sha(row.output),'审查原文与待修复版本不符')
  const result=structured(row.output)
  const assigned=Array.isArray(result.authors)?result.authors:[]
  const reasons=new Map(reviewer.authors.map(id=>[id,[]]))
  for (const item of proposal.checks.filter(c=>!c.ok)) {
    const owner=proposal.files.find(f=>f.name===item.name)?.actor
    check(reasons.has(owner),'未找到需要修正的原作者')
    reasons.get(owner).push(item.name+' · '+item.detail)
  }
  for (const [id,items] of reasons) {
    if (result.verdict==='return' && (!assigned.length || assigned.includes(id)))
      items.push(concise(result.summary,'审查意见'))
    check(items.length,'缺少对应原作者的修复要求')
    reasons.set(id,items.join('\n'))
  }
  return reasons
}

// Return the complete validated summary to the next role whenever it fits.
// Very large groups can be followed by record ID instead of silently losing
// the middle of an assistant's answer. The on-screen excerpt never gates work.
function materials(store,b,tasks) {
  let remaining=20000
  return tasks.map(task=>{
    let summary=task.receipt
    if (task.longReceipt && b.strategy!=='manager') {
      const row=store.entry(task.call)
      check(valid(b,task) && row.thread===b.thread && row.batch===b.id && row.actor===task.id &&
        task.sourceHash && sha(row.output)===task.sourceHash, '助手原文与已核验的版本不符')
      const full=resultOf(task.kind,row.output)?.summary
      if (typeof full==='string' && full.length<=remaining && shortReceipt(full,task.call)===task.receipt) summary=full
    }
    remaining-=summary.length
    return { id:task.id, role:task.role, summary, record:task.call,
      outputs:task.outputs?.map(f=>f.name) ?? [] }
  })
}

export class Run {
  constructor(host, b, transfer) {
    this.transfer=transfer
    this.host = host
    this.store = host.store
    this.broker = host.broker
    this.b = b
    this.signal = (this.controller = new AbortController()).signal
    this.workers = new Map()
  }
  stop(id) {
    if (id === 'manager') {
      this.b.cancelled = true
      this.b.state = 'stopping'
      this.controller.abort()
    } else {
      const t = this.job(id)
      check(t && ['waiting','running'].includes(t.status), '该助手已经结束')
      t.status = t.status === 'running' ? 'stopping' : 'stopped'
      this.workers.get(id)?.abort()
      if (t.status === 'stopped') t.ended = Date.now()
      this.b.partialStop = true
    }
    this.store.save(this.b,'stop-requested',{ actor:id })
  }
  job(id) { return [...this.b.tasks,this.b.reviewer].find(t => t?.id === id) }

  async execute() {
    // The command key has already been accepted. A missing or unwritable
    // working directory must settle the batch just like a failed client.
    this.thread = this.store.thread(this.b.thread)
    this.ws = this.thread.path ? new Workspace(this.store.root,this.thread,this.b,this.host.Engine) : null
    const { b,thread:t,store,ws } = this
    if (b.state === 'closing') return this.finish()
    const data = { request:store.entry(b.user).input, permission:t.permission, allowedClients:b.allowed }
    if (t.path) {
      data.project = t.title
      if(t.projectTools)data.projectTools=true
      if(t.approvalMode==='ai')data.approval='独立 AI 核对，遇到风险转人工'
      if (['local','gemini','codex','grok'].includes(b.client)) data.listing = ws.list('').slice(0,80)
    }
    this.request = data.request
    const response = await this.broker.ask(this,null,t.path ? 'manager':'chat',data)
    this.signal.throwIfAborted()
    const plan = response.parsed
    if (t.path && plan?.action==='work') return manage(this,response)
    if (plan?.action !== 'plan' || !t.path) {
      if (t.path) check(!plan?.files && !plan?.tasks && !plan?.submit, '缺少管家工作决定，未修改工程')
      response.accept()
      b.answer = response.id
      this.complete(plan?.memory)
      return
    }
    Object.assign(b,buildPlan(plan,b,t))
    // Discover a missing native executor before any developer session is opened.
    // Plain chat and read-only plans do not need the command sandbox.
    if (b.reviewer) void ws.engine
    response.accept()
    b.state = 'working'
    store.save(b,'plan',{ tasks:b.tasks.map(t => t.id),review:Boolean(b.reviewer) })
    while (true) {
      await this.dispatch()
      this.signal.throwIfAborted()
      checkSources(t,b)
      if (!b.reviewer) return this.finish()
      const preparing=new AbortController()
      this.workers.set(b.reviewer.id,preparing)
      let proposal
      try {
        proposal=await ws.freeze(AbortSignal.any([this.signal,preparing.signal]))
      } catch (error) {
        if (b.partialStop) throw new Error('已停止审查，本批不会写入')
        throw error
      } finally {
        this.workers.delete(b.reviewer.id)
      }
      this.signal.throwIfAborted()
      if (b.partialStop) throw new Error('已停止指定助手，本批不会写入')
      b.state = 'reviewing'
      store.save(b,'frozen',{ version:proposal.number,revision:proposal.revision })
      await this.task(b.reviewer)
      this.signal.throwIfAborted()
      if (b.partialStop) throw new Error('已停止指定助手，本批不会写入')
      check(valid(b,b.reviewer), b.reviewer.error ?? '审查尚未完成')
      checkSources(t,b)
      if (b.reviewer.verdict === 'return') {
        check(b.reviews.filter(r => r.verdict === 'return').length < 5, '连续审查仍有问题，请核对需求后继续')
        const ids = b.reviewer.authors
        rework(b,ids,repairInstructions(store,b))
        store.save(b,'returned',{ owners:ids,reason:b.reviewer.receipt })
        continue
      }
      check(b.reviewer.verdict === 'pass','审查结果不明，未发起写入')
      if (b.notes.some(n => n.actor === 'manager' && n.status === 'queued')) {
        const extra = await this.broker.ask(this,null,'amend',{
          request:this.request, receipts:materials(store,b,b.tasks), review:materials(store,b,[b.reviewer])[0].summary, files:proposal.files.map(f => f.name)
        })
        const verdict = extra.parsed
        check(['continue','return'].includes(verdict?.action), '补充要求需要重新派单，未写入工程')
        if (verdict.action === 'return') {
          b.reviewer.verdict = 'return'
          rework(b,verdict.authors,concise(verdict.summary))
          store.save(b,'amended')
          continue
        }
      }
      verifyRoles(store,b,t,proposal.revision)
      readyForApproval(this)
      return
    }
  }

  async dispatch() {
    const b = this.b
    const pool=new TaskPool(this)
    try { await pool.wait('all') }
    finally { await pool.drain() }
    if (b.partialStop) throw new Error('已停止指定助手，其余独立分支的回执已保留')
    for (const t of b.tasks) check(valid(b,t), t.error ?? '缺少前置任务回执 · ' + t.role)
  }

  async task(task) {
    const { b,ws,thread,store } = this
    const ticket = beginTask(b,task)
    const controller = new AbortController()
    this.workers.set(task.id,controller)
    const signal = AbortSignal.any([controller.signal,this.signal])
    const context = { b,ws,thread,signal }
    store.save(b,'issued',ticket)
    try {
      // The manager's whole request is not automatically shared with each
      // new assistant. A reviewer must see the goal and delivered amendments.
      const includeGoal=b.strategy!=='manager' || task.kind==='review'
      const data = { id:task.id, role:task.role, brief:task.brief, ...(includeGoal?{request:this.request}:{}),
        upstream:materials(store,b,task.depends.map(id => this.job(id))), attempt:task.attempt }
      if (task.kind === 'review') {
        const p = b.proposal
        const snapshots=await ws.reviewFiles(signal)
        signal.throwIfAborted()
        store.event(thread.id,b.id,'review-materials',{revision:p.revision,count:p.files.length,
          via:ws.engine.readerName ?? '离线读取'})
        if (b.strategy==='manager') data.amendments=b.notes.filter(n=>n.actor==='manager' && n.status==='delivered')
          .map(n=>store.entry(n.id).input)
        data.revision = p.revision
        data.checks = p.checks
        data.files = p.files.map(f => ({ path:f.name, author:f.actor, version:f.hash,
          text:snapshots.get(f.name), diff:f.before ? ws.diff(f) : undefined }))
        if (JSON.stringify({...data,request:undefined}).length > 220000) {
          for (const f of data.files) if (f.diff && f.diff.length < f.text?.length) delete f.text
        }
        check(JSON.stringify({...data,request:undefined}).length <= 360000, '本次变更超出单次审查范围，请分批提交')
      } else {
        data.listing = ws.list('').slice(0,80)
        if (task.returns) data.returns=task.returns
        const paths = [...new Set([...task.paths,...(task.outputs ?? []).map(f => f.name)])]
        data.files = paths.map(path => ({ path, text:ws.read(path, task) }))
        if (task.fix) data.fix = task.fix
        check(JSON.stringify({...data,request:undefined}).length <= 240000, '本次助手材料过多，请减少引用文件')
      }
      const response = await this.broker.ask(context,task,task.kind,data)
      const parsed=task.kind==='read' ? resultOf('read',response.raw) : response.parsed
      signal.throwIfAborted()
      assertAttempt(b,task,ticket)
      check(parsed && typeof parsed.summary === 'string', '助手回执格式无效，详见原文')
      if (task.kind === 'write') {
        const previous = task.outputs?.map(f => [f.name,f.hash])
        ws.apply(task,parsed.files)
        if (previous) check(sha(JSON.stringify(previous)) !== sha(JSON.stringify(task.outputs.map(f => [f.name,f.hash]))), '返工未改变文件版本')
      }
      if (task.kind === 'review') {
        const p = b.proposal
        check(p.revision === ticket.input && ['pass','return','unknown'].includes(parsed.verdict), '审查版本或结论无效')
        for (const f of p.files) ws.candidate(f)
        const errors = p.checks.filter(c => !c.ok)
        const owners = errors.map(c => p.files.find(f => f.name === c.name).actor)
        task.verdict = errors.length ? 'return' : parsed.verdict
        const supplied = parsed.verdict==='return' && Array.isArray(parsed.authors) ? parsed.authors : []
        task.authors = [...new Set([...owners,...supplied])]
        if (task.verdict === 'return' && !task.authors.length) task.authors = [...new Set(p.files.map(f => f.actor))]
        if (errors.length) parsed.summary = errors.map(e => e.name + ' · ' + e.detail).join('\n')
        b.reviews.push({ number:p.number, revision:p.revision, verdict:task.verdict, summary:shortReceipt(parsed.summary,task.call), call:task.call })
      }
      acceptTask(b,task,ticket,parsed.summary)
      store.save(b,'accepted',{ ...ticket, session:task.session,seal:task.seal,call:task.call,
        sourceHash:task.sourceHash,client:task.client,kind:task.kind,role:task.role,verdict:task.verdict })
    } catch (e) {
      task.ended = Date.now()
      task.status = signal.aborted ? 'stopped':'failed'
      task.error = signal.aborted ? '已停止' : e.message
      store.save(b, task.status, { actor:task.id, message:task.error })
    } finally {
      this.workers.delete(task.id)
    }
  }

  async finish() {
    const { b,store } = this
    b.state = 'closing'
    const confirmed = b.verified ? delivery(store,this.thread,b) : null
    store.save(b,'closing')
    const receipts=materials(store,b,b.tasks)
    const response = await this.broker.ask(this,null,'close',{
      ...(b.reportClient && b.reportClient!==b.client?{delegated:true}:{}),
      ...(b.strategy==='manager'?{own:b.author?.outputs.map(f=>f.name)??[],description:b.author?.summary??b.description,
        retired:(b.retiredTasks??[]).map(t=>({id:t.id,status:t.status})),reviewed:Boolean(b.reviewer)}:{}),
      request:store.entry(b.user).input, receipts, review:b.reviewer ? materials(store,b,[b.reviewer])[0].summary : undefined,
      ...(b.afterPass && (!b.reportClient || b.reportClient===b.client)?{afterPass:{
        checked:b.proposal.checks.filter(c=>!c.integrityOnly).map(c=>c.name),
        observed:b.afterPass.observed.map(c=>c.name),
        operations:(b.tools??[]).filter(r=>r.call===b.submission).map(r=>{
          const {tool,ok,steps,screens}=operationEvidence(r)
          return {tool,ok,steps,screens}
        })
      }}:{}),
      ...(b.memoryRetry?{previousAnswer:structured(store.entry(b.memoryRetry.answer).output)?.answer??store.entry(b.memoryRetry.answer).output,reason:b.memoryRetry.reason,
        instruction:'仅补记忆收尾，不得重复任务，保留已核实的结论。',version:memoryVersion(this.thread)}:{}),
      verified:b.verified, files:b.proposal?.files.map(f => f.name) ?? [], delivery:confirmed
    })
    this.signal.throwIfAborted()
    b.report = response.id
    validateReport(response.parsed,confirmed)
    if (confirmed) delivery(store,this.thread,b)
    else checkSources(this.thread,b)
    response.accept()
    b.answer = response.id
    this.complete(response.parsed.memory)
  }

  complete(memory) {
    const { b,store,thread:t } = this
    store.lock(() => {
      const active = store.thread(t.id)
      check(active.epoch === b.epoch && active.manager === b.manager, '任期已失效')
      const answer=store.entry(b.answer)
      const client=b.reportClient??b.client
      check(answer.thread===t.id && answer.actor==='manager' && answer.batch===b.id &&
        answer.meta.done && answer.meta.client===client && answer.meta.session===(b.reportSession??b.session),
        '记忆来源与实际管家答复不一致')
      const accepted=store.one("SELECT data FROM journal WHERE thread=? AND batch=? AND kind='receipt' AND json_extract(data,'$.id')=?",t.id,b.id,answer.id)
      check(accepted && JSON.parse(accepted.data).sourceHash===sha(answer.output),'答复与原始回执不符')
      const user=store.entry(b.user)
      check(user.kind==='user' && user.batch===b.id && user.actor==='manager' && user.thread===t.id,
        '记忆决定缺少本轮有效用户原文')
      const messages=[{id:user.id,text:user.input}]
      for (const n of b.notes.filter(n=>n.actor==='manager'&&n.status==='delivered')) {
        const note=store.entry(n.id),call=store.entry(n.call)
        check([note,call].every(e=>e.thread===t.id && e.batch===b.id && e.actor==='manager') &&
          note.kind==='note' && call.kind==='turn' && call.meta.done && !call.meta.superseded &&
          call.meta.client===b.client && call.meta.session===b.session,'补话原文与本轮管家送达凭证不符')
        messages.push({id:note.id,text:note.input})
      }
      try {
        b.memory=t.path?closeMemory(active,b,memory,{
          client,cursor:b.answer,version:b.memoryVersion??memoryVersion(t),
          request:messages.map(m=>m.text).join('\n'),messages,delegated:client!==b.client,
          prior:id=>transcript(store,active).rows.find(row=>row.user<b.user &&
            (row.cursor===id || row.user===id)),
          allow:m=>client===b.client && memoryAllowed(accessOf(active),m) &&
            (store.session(t.id,'manager',client)?.grants??[]).includes(m.version)
        }):'unchanged'
      } catch (error) {
        // The optional note has its own outcome. The verified answer, its
        // original messages and any completed work still seal exactly once.
        b.memory='skipped'
        store.event(t.id,b.id,'memory-skipped',{answer:b.answer,reason:error.message.slice(0,180)})
      }
      delete b.pendingMemory
      if (b.memoryRetry) {
        const prior=store.entry(b.memoryRetry.answer)
        store.change(prior.id,prior.output,{...prior.meta,visible:false,superseded:true})
      }
      delete b.memoryRetry
      if (!answer.meta.visible) store.change(answer.id,answer.output,{...answer.meta,visible:true})
      sealExchange(store,active,b)
      b.state = 'done'
      store.saveThread(active)
      store.save(b,'done',{ memory:b.memory })
    })
  }
}
