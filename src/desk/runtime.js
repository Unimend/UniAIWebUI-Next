import { basename, join, dirname } from 'node:path'
import { mkdirSync, realpathSync } from 'node:fs'
import { check, directory, DESK, LOCAL, sha } from '../common.js'
import { Subscriptions } from '../providers/subscriptions.js'
import { clients, clientOptions } from '../providers/official.js'
import { chooseProject, rootOf } from '../executor/files.js'
import { authorize, publish, reconcilePublication } from '../executor/publish.js'
import { FinderArchive } from './finder.js'
import { Ledger, terminal, uuid } from './ledger.js'
import { structured } from './plan.js'
import { messageText } from './input.js'
import { validateAttachments, saveAttachments, attachmentProof } from './attachments.js'
import { delivery, conflictingReport } from './delivery.js'
import { resumeReport } from './report.js'
import { Broker } from './broker.js'
import { Run } from './run.js'
import { StageService } from './stage-service.js'
import { activeSummary, summaryJob } from './stage-summary.js'
import { previewHandoff, prepareSend, reviewDelivery, markUnknown } from './handoff.js'
import { editMemory, memoryVersion } from './project-memory.js'
import { checkSources } from '../executor/workspace.js'
import { evaluateApproval } from './auto-approval.js'
import { ProjectJobs } from './project-jobs.js'

function newThread(client, title, project = {}) {
  return { id:uuid(), title, ...project, client, manager:uuid(), epoch:1,
    permission:project.path ? 'confirm' : 'read', collaborators:[], memory:[], created:Date.now() }
}

function settleNotes(b) {
  for (const n of b.notes) {
    if (n.status==='sending') n.status='uncertain'
    else if (n.status==='queued') n.status='stopped'
  }
}

export class Runtime {
  constructor({ root = DESK, practice = join(LOCAL,'practice'), open, Engine, projectRunner, subscriptions = false, catalog = clients, archive = root === DESK } = {}) {
    check(!projectRunner || !subscriptions && root!==DESK,'正式环境不可替换工程工具')
    this.store = new Ledger(root)
    this.practice = practice
    if (subscriptions) {
      check(!open && catalog===clients && !Engine && (subscriptions===true || subscriptions==='test'),
        '独立登录不能与模拟客户端或执行器共用')
      this.subscriptions=this.store.subscriptions=new Subscriptions(this.store,{testing:subscriptions==='test'})
    }
    this.catalog = this.subscriptions ? ()=>this.subscriptions.catalog() : catalog
    this.Engine = Engine
    this.broker = new Broker(this.store,open,id=>this.catalog().some(c=>c.id===id && c.available))
    this.running = new Map()
    this.idle = new Map()
    this.stages=new StageService(this)
    this.projectJobs=new ProjectJobs(this.store,projectRunner)
    this.recover()
    if (archive) this.archive = new FinderArchive(this.store,practice)
  }
  recover() {
    for (const b of this.store.openJobs()) {
      if (b.state === 'approval' || b.state === 'uncertain') continue
      if (b.state === 'assessing') {
        b.state='approval'
        b.aiApproval={status:'manual',reason:'审批期间服务中断，请你核对。未自动重发。',revision:b.proposal.revision}
        b.readyAt=Date.now()
      } else if (b.state === 'publishing') {
        b.state = 'uncertain'
        b.error = '上次提交未返回确认，请先核对磁盘结果。'
      } else {
        b.state = b.verified ? 'memory-pending' : 'interrupted'
        b.error = b.verified ? '已核验写入，收尾未确认。' : 'Runtime 中断，原请求不会自动重发。'
      }
      for (const e of this.store.entries(b.id)) {
        if (e.meta.state === 'streaming') {
          this.store.change(e.id,e.output,{ ...e.meta, state:'interrupted' })
          if (e.actor==='manager' && !b.verified && b.route && !b.route.accepted && !b.notDispatched)
            markUnknown(this.store,b,e.meta.client,e.id)
        }
      }
      if(b.activeTool){
        b.tools??=[]
        b.tools.push({tool:b.activeTool.tool,ok:false,output:'操作期间服务中断，未自动重试。'})
        delete b.activeTool
      }
      settleNotes(b)
      for (const j of [...b.tasks,b.reviewer,b.approver].filter(Boolean)) {
        if (['waiting','running','stopping'].includes(j.status)) j.status = 'interrupted'
      }
      this.store.save(b,'recovered',{ state:b.state })
    }
  }
  async close() {
    for (const run of this.running.values()) run.controller.abort()
    await Promise.allSettled([this.stages.close(),this.broker.close(),...this.idle.values()])
    await this.projectJobs.close()
    await this.subscriptions?.close()
    this.archive?.close()
    this.store.close()
  }

  validateClient(id) {
    const provider=this.catalog().find(c=>c.id===id)
    check(provider?.available,provider?.detail || '所选客户端不可用，原会话已保留')
    return id
  }

  preview({thread,client,text,range,model,effort,attachments}) {
    this.validateClient(client)
    const t=this.store.thread(thread)
    if (t.path) rootOf(t)
    const files=validateAttachments(attachments)
    return previewHandoff(this.store,t,{client,text:messageText(text,files.length),range,model,effort,attachmentProof:attachmentProof(files)})
  }
  async options(client,thread) {
    const available=this.catalog().find(item=>item.id===client)
    check(available,'请先选择官方客户端')
    if (!available.available) return {status:'unavailable',detail:available.detail,models:[]}
    const t=thread && this.store.thread(thread)
    const item=t && this.broker.connections.get([t.id,'manager',client].join(':'))
    const session=item?.session
    const old=t && this.store.verifiedSession(t,'manager',client)
    const signal=AbortSignal.timeout(22000)
    if (session?.options && !session.error && session.id===old?.id && !old.invalid && !this.store.active(thread))
      { item.verify(); return session.options(signal) }
    if (client!=='local' && this.subscriptions) return this.subscriptions.options(client,signal)
    return clientOptions(client,join(this.store.root,'option-probes',client),signal)
  }

  async subscription(req) {
    check(this.subscriptions && Object.keys(req).every(key=>['op','action','client','revision'].includes(key)),
      '本环境不提供真实订阅登录。')
    if (req.action==='pause' || req.action==='reuse') {
      const busy=this.store.openJobs().some(b=>b.client===req.client || b.allowed?.includes(req.client))
      check(!busy && !this.stages.running.size,'请先完成或停止使用此客户端的任务。')
      for (const [key,item] of this.broker.connections)
        if (key.endsWith(':'+req.client) && item.session.turn) throw new Error('客户端仍在处理消息。')
    }
    const result=await this.subscriptions.action(req)
    if (req.action==='pause') for (const key of this.broker.connections.keys())
      if (key.endsWith(':'+req.client)) this.broker.drop(key)
    return result
  }
  command({ key, ...command }) {
    const store = this.store
    let after
    const result = store.command(key,command,() => {
      const { op } = command
      check(op==='send' || command.attachments===undefined,'补话仅支持文本，请在下一轮发送附件')
      if (op === 'open' || op === 'practice') {
        let path = command.path
        if (op === 'practice') {
          mkdirSync(this.practice, { recursive:true, mode:0o700 })
          directory(this.practice)
          path = join(this.practice,'练习-' + uuid().slice(0,8))
          mkdirSync(path, { mode:0o700 })
        }
        const project = chooseProject(path, this.practice)
        this.archive?.checkProject(project.path)
        const existing = store.byFolder(project.folder)
        const t = existing ?? newThread(this.validateClient(command.client ?? 'local'),basename(project.path),project)
        if (existing && existing.path !== project.path) {
          check(!this.projectJobs.active.has(existing.id),'工程任务执行中')
          check(!store.active(t.id) && !activeSummary(store,t.id), '项目仍有活动批次，不能切换目录')
          Object.assign(t,project)
          t.title = basename(project.path)
        }
        store.saveThread(t)
        store.event(t.id,null,'selected')
        return { thread:t.id }
      }
      if (op === 'send') {
        const client = this.validateClient(command.client)
        const files=validateAttachments(command.attachments)
        const input = messageText(command.text,files.length)
        const t = command.thread ? store.thread(command.thread) :
          newThread(client, input.trim().replace(/\s+/g,' ').slice(0,32).toWellFormed())
        if (t.path) rootOf(t)
        check(!store.active(t.id), '当前任务仍在进行，请补充指令或处理待审批项')
        check(!this.projectJobs.active.has(t.id),'工程工具正在运行，请先等待它结束或停止')
        const selection={}
        for (const id of ['model','effort']) if (command[id]!=null && command[id]!=='') {
          check(client!=='local' && typeof command[id]==='string' && command[id].length<=512 &&
            command[id].trim()===command[id] && !/[\x00-\x1f\x7f]/.test(command[id]),'请选择客户端提供的模型与档位')
          selection[id]=command[id]
        }
        if (command.singleReply) check(command.singleReply===true && t.practice && t.permission==='read' &&
          !t.collaborators.length && client===t.client,'单次回执只用于独立只读练习')
        const transfer=prepareSend(store,t,{...command,text:input,attachmentProof:attachmentProof(files)})
        const enabled=new Set(this.catalog().filter(c=>c.available).map(c=>c.id))
        const allowed = client === 'local' ? ['local'] : [...new Set([client,...t.collaborators.filter(id=>enabled.has(id))])]
        const b = { id:uuid(),thread:t.id,client,allowed,manager:t.manager,epoch:t.epoch,folder:t.folder,
          ...(t.approvalMode==='ai'?{approvalMode:'ai'}:{}),
          route:transfer.route,memoryVersion:memoryVersion(t),selection,...(command.singleReply?{singleReply:true}:{}),state:'thinking',created:Date.now(),sources:[],tasks:[],reviewer:null,reviews:[],notes:[] }
        store.saveThread(t)
        store.save(b,'created',{ client })
        b.user = store.add(b,'manager','user',input,files.length?{attachments:files.map(f=>f.meta)}:{})
        saveAttachments(store,b,files)
        if (transfer.access?.since===-1) transfer.access.since=b.user
        store.save(b,'received',{ id:b.user })
        if (b.route.mode!=='native') store.event(t.id,b.id,'handoff-confirmed',{mode:b.route.mode,
          client,hash:b.route.hash,digest:b.route.digest,edited:b.route.edited})
        after = () => this.start(b,transfer)
        return { thread:t.id,batch:b.id }
      }
      const t = store.thread(command.thread)
      if(['project-run','cancel-tool','stop-preview'].includes(op)){
        const job=this.projectJobs.begin(t,command)
        after=job.start
        return {thread:t.id,job:job.id}
      }
      if (op==='stop-summary') {
        after=this.stages.cancel(t,command.job)
        return {thread:t.id,job:command.job}
      }
      check(!activeSummary(store,t.id),'该对话正在整理阶段摘要，请等待或先停止')
      if (op==='stage-summary') {
        const scheduled=this.stages.schedule(t,command)
        after=scheduled.activate
        return {thread:t.id,job:scheduled.id}
      }
      if (op==='memory-edit') {
        check(t.path && !store.active(t.id),'只能在空闲项目中维护长期记忆')
        rootOf(t)
        const entry=editMemory(t,command)
        if (entry) {
          store.saveThread(t)
          store.event(t.id,null,'memory-edit',{version:entry.version,action:entry.action,target:entry.target})
        }
        return {thread:t.id,version:memoryVersion(t)}
      }
      if (op === 'renew-session') {
        check(!store.active(t.id) && !this.projectJobs.active.has(t.id),'请先等待当前任务结束')
        t.needsRenew=true
        store.saveThread(t)
        store.event(t.id,null,'renew')
        after=()=>{this.broker.drop([t.id,'manager',t.client].join(':'))}
        return { thread:t.id }
      }
      if (op === 'permission') {
        check(t.path && !store.active(t.id), '只能在空闲项目中调整权限')
        check(!this.projectJobs.active.has(t.id) && (command.projectTools===undefined || typeof command.projectTools==='boolean'),'工程操作正在运行或权限无效')
        t.projectTools=command.projectTools===true
        check(['read','confirm'].includes(command.permission) && Array.isArray(command.collaborators), '项目权限无效')
        t.permission = command.permission
        check(['manual','ai'].includes(command.approvalMode??'manual') &&
          (command.approvalMode!=='ai' || command.permission==='confirm'),'审批方式无效')
        t.approvalMode=command.approvalMode??'manual'
        t.collaborators = [...new Set(command.collaborators.map(id => this.validateClient(id)))].filter(c => c !== 'local')
        store.saveThread(t)
        store.event(t.id,null,'permission',{ permission:t.permission,approvalMode:t.approvalMode,projectTools:t.projectTools,collaborators:t.collaborators })
        return { thread:t.id }
      }
      const run = this.running.get(command.batch)
      const b = run?.b ?? store.batch(command.batch)
      if (op==='review-delivery') {
        check(!run && !store.active(t.id),'请等待当前批次结束')
        reviewDelivery(store,t,b,command)
        return {batch:b.id}
      }
      if (op === 'retry-resume') {
        const previous=store.verifiedSession(t,'manager','codex')
        check(!run && b.state==='blocked' && b.busy?.session && b.client==='codex' &&
          b.thread===t.id && b.manager===t.manager && b.epoch===t.epoch && b.folder===t.folder &&
          store.batches(t.id,1)[0]?.id===b.id && previous?.id===b.busy.session && previous.cursor===b.busy.cursor &&
          !b.cancelled && !b.verified && !b.proposal && !b.tasks.length && !b.notes.length && !b.managerCall,
          '只能重连原会话上最近一条未发出的消息')
        check((b.memoryVersion??0)===memoryVersion(t) && b.busy.permission===t.permission && b.allowed.every(c=>c==='codex'||t.collaborators.includes(c)),
          '项目权限已变化，请重新确认消息')
        const entries=store.entries(b.id)
        const [request]=entries
        check(entries.length===1 && request.id===b.user && request.kind==='user' && request.thread===t.id &&
          request.actor==='manager' && sha(request.input)===b.busy.request && !store.publication(b.id),
          '未能证实本条消息尚未发出')
        if (t.path) rootOf(t)
        this.validateClient('codex')
        b.reopening=previous.id
        delete b.notDispatched
        delete b.diagnostic
        delete b.busy
        delete b.error
        delete b.ended
        b.state='thinking'
        store.save(b,'retry-resume',{user:b.user})
        after = () => this.start(b)
        return {batch:b.id}
      }
      if (op === 'summarize') {
        check(!run,'批次尚在运行')
        this.validateClient(b.client)
        resumeReport(store,t,b)
        after = () => this.start(b)
        return { batch:b.id }
      }
      if (op==='retry-memory') {
        check(!run && !store.active(t.id) && b.pendingMemory && !b.verified && !b.proposal && !store.publication(b.id)
          && b.state==='memory-pending' && b.thread===t.id && b.manager===t.manager && b.epoch===t.epoch &&
          b.folder===t.folder && t.path && b.client===t.client && store.batches(t.id,1)[0]?.id===b.id &&
          command.version===memoryVersion(t) && b.answer===command.answer && b.session===store.verifiedSession(t,'manager',t.client)?.id,
          '仅能补做本次未完成的记忆收尾，请核对最新版本')
        this.validateClient(t.client)
        checkSources(t,b)
        const old=store.entry(b.answer)
        check(old.actor==='manager' && old.batch===b.id && old.thread===t.id && old.meta.done &&
          old.meta.session===b.session,'原管家回执与记忆收尾不匹配')
        b.memoryRetry={answer:old.id,reason:b.error}
        b.memoryVersion=memoryVersion(t)
        delete b.error
        delete b.ended
        b.state='closing'
        store.save(b,'memory-retry',{previous:old.id})
        after=()=>this.start(b)
        return {batch:b.id}
      }
      if (op === 'finish') {
        check(!run && b.thread === t.id && store.batches(t.id,1)[0]?.id === b.id &&
          b.verified && command.revision === b.verified.revision && b.client === t.client,
          '仅能补全当前项目最近一次已核验的收尾')
        const old = b.answer && store.entry(b.answer)
        check(b.state === 'memory-pending' || (b.state === 'done' && old && conflictingReport(structured(old.output))),
          '该批次不需要重新收尾')
        const reportClient = this.validateClient(command.client ?? b.client)
        check(b.allowed.includes(reportClient) &&
          (reportClient === b.client || t.collaborators.includes(reportClient)),
          '本次审批或当前项目没有启用这个协作客户端')
        if (reportClient===b.client) check(b.session && store.verifiedSession(t,'manager',reportClient)?.id===b.session,
          '补收尾必须使用本次任务的管家会话')
        const proof = delivery(store,t,b)
        if (old) {
          store.change(old.id,old.output,{...old.meta,visible:false,superseded:true})
          // A replacement report supersedes only the old report. The
          // manager can inspect and revise its notes independently.
          if (b.contextProof && t.access?.anchor===b.contextProof.anchor) t.access.anchor=b.contextProof.parent
          delete b.contextProof
          store.saveThread(t)
        }
        delete b.answer
        delete b.error
        delete b.memory
        delete b.ended
        b.state = 'closing'
        b.memoryVersion=memoryVersion(t)
        b.reportClient = reportClient
        store.save(b,'finish-only',{ previous:old?.id ?? b.report, client:reportClient, receipt:proof.receipt })
        after = () => this.start(b)
        return { batch:b.id,revision:command.revision }
      }
      check(b.thread === t.id && !terminal(b.state), '该任务已结束或与当前项目不符')
      if (['stop','note','edit-note','withdraw-note','steer-note'].includes(op) && command.actor && command.actor !== 'manager') {
        const task = run?.job(command.actor)
        check(task && (command.attempt == null || command.attempt === task.attempt), '助手已切换至新的尝试')
      }
      if (op === 'stop') {
        if (b.state === 'approval') {
          check(!command.actor || command.actor === 'manager', '审查已结束')
          b.cancelled = true
          b.state = 'stopped'
          store.save(b,'stopped')
          after = () => this.broker.complete(b)
        } else {
          check(run && !['publishing','uncertain','stopping'].includes(b.state) && !b.verified,'当前状态不能停止，已发生的写入不会回滚')
          run.stop(command.actor || 'manager')
        }
        return { batch:b.id }
      }
      if (['note','edit-note','withdraw-note','steer-note'].includes(op)) {
        check(!b.singleReply,'只读练习的单次回执不接受额外提示')
        const actor = command.actor || 'manager'
        const task = run?.job(actor)
        check(run && ['thinking','working','reviewing','closing'].includes(b.state) && !b.verified &&
          (actor === 'manager' || (task && ['running','waiting'].includes(task.status))), '该角色暂时不能补话')
        check(command.queued===undefined || typeof command.queued==='boolean','补话方式无效')
        const prior=op==='note'?null:b.notes.find(n=>n.id===command.note && n.actor===actor)
        if(op!=='note'){
          check(prior?.status==='queued' && !prior.call && (!task || command.attempt===task.attempt),
            '这条补话已经送出或对应的任务已改变，未执行操作')
          if(op==='steer-note'){
            check(this.broker.isImmediate(b, actor),'当前客户端暂不支持即时补话，仍保留在队列中')
            prior.status='sending'
            store.save(b,'note-steering',{actor,id:prior.id})
            after=()=>this.broker.steer(b,prior)
            return {batch:b.id,note:prior.id,status:prior.status}
          }
          if(op==='withdraw-note'){
            prior.status='withdrawn'
            store.save(b,'note-withdrawn',{actor,id:prior.id})
            return {batch:b.id,note:prior.id,status:prior.status}
          }
        }
        // Keep the original immutable for local inspection. Only the
        // replacement in the same queue slot may reach the native client.
        const now = !prior && !command.queued && this.broker.isImmediate(b, actor)
        const id = store.add(b,actor,'note',messageText(command.text),{ attempt:task?.attempt,...(prior?{replaces:prior.id}:{}) })
        const note = { actor,id,status:now ? 'sending':'queued',...(prior?{replaces:prior.id}:{}) }
        if(prior){
          prior.status='withdrawn'
          b.notes.splice(b.notes.indexOf(prior)+1,0,note)
        }else b.notes.push(note)
        store.save(b,prior?'note-replaced':'note-added',{actor,id,...(prior?{previous:prior.id}:{})})
        if (now) after = () => this.broker.steer(b,note)
        return { batch:b.id,note:id,status:note.status }
      }
      if (op === 'reconcile') {
        check(b.state === 'uncertain', '仅可核对未确认的提交')
        after = () => {
          const result = reconcilePublication(store,b.id)
          if (result.verified) {
            result.state = 'memory-pending'
            result.error = '已核实原提交，没有重新写入。收尾需由管家确认。'
            store.save(result,'reconciled')
          }
        }
        return { batch:b.id }
      }
      check(['approve','reject'].includes(op) && b.state === 'approval' && command.revision === b.proposal.revision, '审批已结束或版本不匹配')
      if (op === 'reject') {
        b.decision = { allow:false,revision:command.revision,time:Date.now() }
        b.state = 'rejected'
        store.save(b,'rejected',{ revision:b.decision.revision })
        after = () => this.broker.complete(b)
      } else {
        authorize(store,b,t,command.revision,key)
        after = () => {
          const result = publish(store,b.id)
          if (result.state === 'closing') this.start(result)
        }
      }
      return { batch:b.id,revision:command.revision }
    })
    if (!result.replay && after) {
      try { after() }
      catch (error) {
        // The key and intent were committed already. Let the UI look up
        // that receipt rather than treating a side-effect failure as denial.
        throw Object.assign(new Error('已受理，执行结果待核对', {cause:error}),{uncertain:true})
      }
    }
    return result
  }
  start(b,transfer) {
    const run = new Run(this,b,transfer)
    this.running.set(b.id,run)
    const done = run.execute().then(()=>evaluateApproval(run)).catch(error => {
      const stopped = b.cancelled || b.partialStop || run.signal.aborted
      b.state = b.verified || b.pendingMemory ? 'memory-pending' : stopped ? 'stopped' : 'blocked'
      b.error = b.cancelled ? '已停止本批，未提交工程变更。' : error.message.slice(0,600)
      settleNotes(b)
      for (const job of [...b.tasks,b.reviewer,b.approver].filter(Boolean)) {
        if (['waiting','running','stopping'].includes(job.status)) job.status = stopped ? 'stopped':'blocked'
      }
      this.store.save(b,b.state,{ error:b.error })
    }).finally(() => {
      this.running.delete(b.id)
      this.idle.delete(b.id)
      if (terminal(b.state)) this.broker.complete(b)
    })
    this.idle.set(b.id,done)
  }
  async waitSummary(thread,id) {
    await this.stages.running.get(id)?.promise
    return summaryJob(this.store,this.store.thread(thread),id)
  }
  async wait(id) {
    await this.idle.get(id)
    return this.store.batch(id)
  }
}
