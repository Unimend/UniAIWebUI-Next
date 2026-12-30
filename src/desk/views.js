import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { check, DESK } from '../common.js'
import { hasNight } from '../night-viewer.js'
import { info, listFolder, pathIn, readText, rootOf } from '../executor/files.js'
import { executorStatus } from '../executor/codex.js'
import { Workspace } from '../executor/workspace.js'
import { terminal } from './ledger.js'
import { structured } from './plan.js'
import { canSummarize } from './report.js'
import { replay, hasReplay } from './replay.js'
import { handleOutputs } from './outputs.js'
import { globalSearch } from './global-search.js'
import { handoffReceipt, pendingDelivery } from './handoff.js'
import { activeSummary, summaryJob, summaryState } from './stage-summary.js'
import { sessionOwned, transcript } from './transcript.js'
import { memoryVersion, memoryHistory, selectMemory } from './project-memory.js'
import { MAX_USER_INPUT_TEXT_CHARS } from './input.js'
import { viewAttachment } from './attachments.js'

const run = promisify(execFile)
export async function picker() {
  try {
    if(process.platform==='win32')return await (await import('../windows/shell.js')).pickFolder()
    const { stdout } = await run('/usr/bin/osascript', [
      '-e','activate','-e','POSIX path of (choose folder with prompt "为 UniAI 选择本机工程")'
    ],{ timeout:180000 })
    return { path:stdout.trim() }
  } catch (e) {
    if (e.stderr?.includes('-128')) return { cancelled:true }
    throw new Error('无法打开系统选择器，可直接粘贴绝对路径。')
  }
}

function streamText(row) {
  if (!row?.output) return ''
  if (row.meta.independent || row.meta.stage==='chat') return row.output
  const value = row.output.trimStart()
  if (!/^(?:```(?:json)?\s*)?\{/.test(value)) return row.output
  const obj = structured(value)
  if (typeof obj?.answer === 'string') return obj.answer
  if (typeof obj?.summary === 'string') return obj.summary
  if (row.meta.done && row.meta.visible && !obj?.action) return row.output
  const match = value.match(/"(?:answer|summary)"\s*:\s*"((?:[^"\\]|\\.)*)/)
  if (match) {
    try { return JSON.parse('"' + match[1] + '"') } catch {}
  }
  return ''
}
const metric=(rows,key)=>rows.length && rows.every(r=>Number.isSafeInteger(r.meta[key])) ?
  rows.reduce((sum,r)=>sum+r.meta[key],0):null
// Keep the final total unknown until every request has reported. A running
// turn should not hide the usage of already completed requests.
function reportedUsage(rows) {
  const known=rows.filter(r=>Number.isSafeInteger(r.meta.tokens))
  return known.length && known.length<rows.length ?
    {reportedTokens:metric(known,'tokens'),reportedCalls:known.length} : {}
}
const aggregate = rows => ({
  ...reportedUsage(rows),
  input:metric(rows,'input'), output:metric(rows,'output'),
  calls:rows.length, ms:rows.length && rows.every(r => Number.isFinite(r.meta.ms)) ? rows.reduce((n,r) => n + r.meta.ms,0) : null,
  tokens:rows.length && rows.every(r => Number.isSafeInteger(r.meta.tokens)) ? rows.reduce((n,r) => n + r.meta.tokens,0) : null,
  cached:rows.length && rows.every(r => Number.isSafeInteger(r.meta.cached)) ? rows.reduce((n,r) => n + r.meta.cached,0) : null,
  model:[...new Set(rows.map(r=>r.meta.model).filter(Boolean))].join(' → ') || undefined
})

export function viewBatch(rt, b) {
  // Large file prompts and completed assistant responses are loaded only
  // when their original is opened. Polls need usage and the visible turn.
  const entries = rt.store.rows(`SELECT id,actor,kind,meta,
      CASE WHEN kind IN ('user','note') THEN substr(input,1,2048) ELSE '' END AS input,
      CASE WHEN kind IN ('user','note') THEN length(input) END AS characters,
      CASE WHEN id=? OR json_extract(meta,'$.state')='streaming' THEN output ELSE '' END AS output
      FROM original WHERE batch=? AND thread=? ORDER BY id`,b.answer ?? -1,b.id,b.thread)
    .map(entry=>({...entry,meta:JSON.parse(entry.meta)}))
  const turns = entries.filter(e => e.kind === 'turn')
  for (const entry of turns) {
    if (entry.meta.state==='streaming' && !entry.output && entry.meta.lastProgress) {
      entry.output=rt.store.one(`SELECT output FROM original WHERE id=? AND batch=? AND thread=?
        AND actor=? AND kind='progress' AND json_extract(meta,'$.call')=?`,
        entry.meta.lastProgress,b.id,b.thread,entry.actor,entry.id)?.output ?? ''
    }
  }
  const calls = id => turns.filter(r => r.actor === id)
  const streaming = id => calls(id).findLast(e => e.meta.state === 'streaming')
  const roles = [{ id:'manager', role:b.folder ? '项目管家' : '助手', client:b.reportClient ?? b.client },
    ...b.tasks,...(b.retiredTasks??[]),...(b.reviewer ? [b.reviewer] : []),...(b.approver?[b.approver]:[])].map(job => {
    const { id,role,kind,status,client,attempt,depends,receipt,error,started,ended,brief,input } = job
    const stream=streamText(streaming(id))
    return { id,role,kind,status,client,attempt,depends,receipt,error,started,ended,brief,inputRevision:typeof input==='string'?input:undefined,
      ...(job.retired?{retired:true}:{}),
      ...aggregate(calls(id)), responding:Boolean(streaming(id)), stream:stream.length>700?'…'+stream.slice(-699).toWellFormed():stream,
      progress:entries.filter(e=>e.kind==='progress' && e.actor===id).length,
      compactions:calls(id).reduce((count,e)=>count+(e.meta.compactions ?? 0),0),
      contextWindow:calls(id).at(-1)?.meta.contextWindow,effort:calls(id).at(-1)?.meta.effort,
      lastInput:calls(id).at(-1)?.meta.input,
      canSteer:rt.broker.isImmediate(b,id) }
  })
  const answer = entries.find(e => e.id === b.answer)
  const request=entries.find(e=>e.id===b.user)
  const notes = b.notes.map(n => {
    const row=entries.find(e=>e.id===n.id)
    return { ...n,text:row?.input,...(row?.characters>2048?{characters:row.characters}:{}) }
  })
  const p = b.proposal
  return { id:b.id, time:b.created, state:b.state,...(b.singleReply?{singleReply:true}:{}), end:b.ended, ready:b.readyAt, client:b.client,
    input:request?.input,...(request?.characters>2048?{inputId:b.user,characters:request.characters}:{}),
    ...(request?.meta.attachments?{attachments:request.meta.attachments}:{}),
    ...(b.strategy==='manager'?{orchestration:{steps:b.steps,own:b.author?.outputs.length??0,
      review:b.reviewRequired===true,unpublished:Boolean(b.unpublished),
      ...(b.afterPass?{afterPass:true,observed:b.afterPass.observed.map(row=>row.name)}:{})}}:{}),
    description:b.description, aiApproval:b.aiApproval, tools:b.tools, activeTool:b.activeTool, answer:streamText(answer),
    finishClients:b.state==='memory-pending' && b.verified ? b.allowed : undefined,
    retryMemory:b.pendingMemory && !b.verified ? b.answer : undefined,
    handoff:b.route?.mode!=='native'?b.route?.mode:undefined,
    issue:b.deliveryIssue,notDispatched:b.notDispatched,diagnostic:b.diagnostic,
    model:b.selection?.model,effort:b.selection?.effort,
    retryResume:b.state==='blocked' && Boolean(b.busy) && !turns.length && !b.notes.length,
    stream:b.verified ? '' : streamText(streaming('manager')), notes, roles, reviews:b.reviews, metrics:aggregate(turns),
    verified:b.verified, error:b.error, memory:b.memory, observed:b.observed, decision:b.decision,
    terminal:terminal(b.state), proposal:p && { number:p.number,revision:p.revision,files:p.files,checks:p.checks } }
}

function state(rt, req) {
  const { store } = rt
  const cursor = store.cursor()
  if (req.after === cursor) return { cursor,unchanged:true }
  const threads = store.threads().map(t => {
    const { memory, access, ...summary } = t
    return { ...summary, state:store.active(t.id)?.state }
  })
  const selected = req.thread && threads.find(t => t.id === req.thread)
  const local=store.root===DESK
  const result = { cursor, threads, clients:rt.catalog(), thread:selected?.id ?? null,
    hasReplay:local && hasReplay(), hasNight:local && hasNight(),
    executor:rt.Engine ? {available:true,detail:'隔离验收使用测试执行器。'} : executorStatus(),
    archive:rt.archive?.status,inputLimit:MAX_USER_INPUT_TEXT_CHARS }
  if (selected) {
    const {records:batches,more}=store.page(selected.id,pageSize(req.limit))
    result.batches = batches.map(b => viewBatch(rt,b))
    if (batches.length && canSummarize(store,store.thread(selected.id),batches.at(-1))) result.batches.at(-1).canSummarize=true
    const t=store.thread(selected.id)
    if(t.path && rt.projectJobs)result.toolRunning=rt.projectJobs.active.has(t.id)
    result.memory = selectMemory(t,'',{limit:20})
    result.memoryVersion=memoryVersion(t)
    result.summaryJob=activeSummary(store,t.id)
    const issue=pendingDelivery(store,t.id)
    if (issue) result.unresolved={batch:issue.id,...issue.deliveryIssue}
    const active=store.session(t.id,'manager',t.client)
    result.needsConfirmation=!!t.forceHandoff || !!t.needsRenew || (active?!sessionOwned(store,t,t.client,active):!!(t.access||batches.some(b=>b.state==='done')))
    if (active) result.choice={client:t.client,model:active.modelId,effort:active.effort,name:active.model}
    result.more = more
    if (Number.isSafeInteger(req.after) && req.after >= 0) {
      const events = store.events(selected.id, req.after, 501)
      result.events = events.slice(0,500)
      if (events.length > result.events.length) result.cursor = result.events.at(-1).seq
    }
  }
  return result
}

const pageSize=n=>Number.isSafeInteger(n)?Math.min(100,Math.max(12,n)):30

export async function handle(rt, req) {
  if (req.op === 'proof') {
    check(rt.store.root===DESK,'只允许读取本机正式工作台自己的验收存档')
    return replay(req.body,viewBatch)
  }
  if (req.op === 'ping') return { version:2 }
  if (req.op === 'lookup') {
    check(typeof req.key === 'string' && /^[a-zA-Z0-9_-]{12,96}$/.test(req.key),'命令编号无效')
    const row = rt.store.one('SELECT result FROM commands WHERE key=?',req.key)
    return row ? { accepted:true, result:JSON.parse(row.result) } : { accepted:false }
  }
  if (req.op === 'state') return state(rt,req)
  if (req.op==='outputs' || req.op==='output-text') return handleOutputs(rt.store,req)
  if (req.op==='global-search' || req.op==='global-record') return globalSearch(rt.store,req)
  if (req.op==='subscription') {
    check(rt.store.root===DESK && rt.subscriptions,'临时工作台不可登录订阅。')
    return rt.subscription(req)
  }
  if (req.op === 'client-options') return rt.options(req.client,req.thread)
  if (req.op === 'handoff-preview') return rt.preview(req)
  if (req.op === 'pick') {
    check(rt.store.root===DESK,'临时工作台仅能使用隔离练习工程')
    return picker()
  }
  if (req.op==='archive-location' || req.op==='archive-open') {
    check(rt.archive,'此环境没有启用访达档案')
    check(Object.keys(req).every(key=>['op','thread','batch','actor','day'].includes(key)),'请从项目或对话选择档案')
    let info
    try { info=rt.archive.describe(req) }
    catch { throw new Error('无法定位这份档案。请核对所属项目、日期和目录权限。已有记录仍保留。') }
    if (req.op==='archive-open') {
      try {
        if(process.platform==='win32')await (await import('../windows/shell.js')).reveal(info.path)
        else await run('/usr/bin/open',[info.path],{timeout:15000})
      }
      catch { throw new Error('未能打开目录，可复制档案路径后手动前往。') }
    }
    return info
  }
  if (req.op === 'command') return rt.command(req.body)
  const {store} = rt
  const t = store.thread(req.thread)
  if(req.op==='open-preview'){
    const current=rt.projectJobs?.preview.get(t.id)
    check(process.platform==='win32'&&t.path&&current&&current.id===req.job,'预览已关闭或过期')
    return (await import('../windows/webview.js')).showPreview(current)
  }
  if(req.op==='live-preview'){
    check(t.path && rt.projectJobs,'当前对话未绑定工程')
    return rt.projectJobs.openFilePreview(t,req.path)
  }
  if(req.op==='project-tools'){
    check(t.path && rt.projectJobs,'当前对话未绑定工程')
    return rt.projectJobs.inspect(t.id)
  }
  if (req.op==='summary-state') return summaryState(store,t,transcript(store,t))
  if (req.op==='summary-job') return summaryJob(store,t,req.job)
  if (req.op==='memory') {
    check(t.path,'独立对话没有项目记忆')
    return {version:memoryVersion(t),history:memoryHistory(t)}
  }
  if (req.op==='older') {
    check(typeof req.before==='string' && req.before,'需要指定历史位置')
    const {records,more}=store.page(t.id,pageSize(req.limit),req.before)
    return {thread:t.id,more,batches:records.map(b=>viewBatch(rt,b))}
  }
  if (req.op === 'search') return store.search(t.id,req.query)
  if (req.op === 'record') {
    const entry = store.entry(req.id)
    check(entry.thread === t.id, '原文不属于该工程')
    return entry
  }
  if (req.op === 'list') return listFolder(t,req.dir)
  if (req.op === 'file') return { text:readText(rootOf(t),req.path).text }
  if (req.op === 'reveal') {
    const root = rootOf(t)
    const path = req.path ? pathIn(root,req.path) : root
    if (req.path) {
      const st = info(path)
      check(st && (st.isDirectory() || readText(root,req.path).text !== null), '尚未写入或文件已移走')
    }
    if(process.platform==='win32')await (await import('../windows/shell.js')).reveal(path,!!req.path)
    else await run('/usr/bin/open',['-R',path])
    return { ok:true }
  }
  const b = store.batch(req.batch)
  check(t.id === b.thread,'任务不属于此对话')
  if (req.op==='attachment') return viewAttachment(store,b,req.position)
  if (req.op==='handoff-receipt') return handoffReceipt(store,t,b)
  if (req.op === 'entries') return store.entries(b.id,req.actor)
  if (req.op === 'evidence') return store.rows('SELECT * FROM journal WHERE batch=? AND kind<>? ORDER BY seq',b.id,'delta').map(e => ({ ...e,data:JSON.parse(e.data) }))
  if (req.op === 'changes') {
    check(b.proposal && b.proposal.revision === req.revision, '版本已改变')
    const ws = Workspace.openRevision(store.root,b)
    return b.proposal.files.map(f => ({ ...f, diff:ws.diff(f), text:ws.candidate(f) }))
  }
  throw new Error('未知操作')
}
