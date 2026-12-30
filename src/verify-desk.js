// Audit the archived 18-prompt exercise only. Never instantiate a Runtime or
// Workspace, open a client, or dereference the project path from temp.json.
import { lstatSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual as equal } from 'node:util'
import { directory, HISTORY, sha } from './common.js'
import { Ledger } from './desk/ledger.js'
import { structured, valid } from './desk/plan.js'
import { conflictingReport, validateReport } from './desk/delivery.js'
import { readText } from './executor/files.js'
import { editText, versionId } from './executor/workspace.js'

const archive = join(HISTORY,'validation')
const methods = {gemini:'session/prompt',codex:'turn/start'}
// Baseline of the retained original messages, including superseded reports.
// This detects later changes to the archive. It is not a client signature.
const originalsDigest = 'fa77d4e797cee51c583da5bb0182dc66ef631e3ae72867a1b6815e39f70cfba1'
class Invalid extends Error {}
function requireFact(ok, label) { if (!ok) throw new Invalid(label) }
function only(rows,label) {
  requireFact(rows.length === 1,label)
  return rows[0]
}
function json(name) {
  const path = join(archive,name + '.json')
  const stat = lstatSync(path)
  requireFact(stat.isFile() && stat.nlink === 1 && stat.size < 16384,'存档格式')
  return JSON.parse(readFileSync(path,'utf8'))
}
const payload = turn => JSON.parse(turn.input.split('\n').at(-1))
// The exercise predates the current list excerpt size. Verify the historical
// excerpt against the stored full reply, independently of today's UI policy.
function archivedReceipt(summary,id) {
  const raw = summary.trim()
  return raw.length<=1000 ? raw : raw.slice(0,630).toWellFormed() +
    '\n…〔完整回执 #' + id + '〕…\n' + raw.slice(-310).toWellFormed()
}
const usage = turns => ({
  prompts:turns.length,
  tokens:turns.reduce((n,t)=>n+t.meta.tokens,0),
  cached:turns.reduce((n,t)=>n+t.meta.cached,0),
  sumTurnMs:turns.reduce((n,t)=>n+t.meta.ms,0)
})

// Pair by native session fingerprint AND dispatch interval. Neither task-list
// order, request file numbering nor completion order implies actual send order.
function matchRequests(turns,events) {
  const requests = Array.from({length:18},(_,index)=>{
    const q = json('request-' + (index+1))
    const at = Date.parse(q.at)
    requireFact(q.n === index+1 && Object.hasOwn(methods,q.client) && q.method === methods[q.client] &&
      Number.isFinite(at) && typeof q.resumed === 'boolean' && /^[0-9a-f]{10}$/.test(q.session),'提示清单')
    return {...q,at}
  })
  const used = new Set()
  const timeline = turns.map(row=>{
    const m = row.meta
    const one = kind => only(events(kind,row.batch).filter(e=>e.data.id === row.id && e.data.actor === row.actor),'派发或回执记录')
    const start = one('dispatch'), end = one('receipt')
    requireFact(one('turn').seq < start.seq && start.seq < end.seq && end.seq < one('answered').seq &&
      start.data.stage === m.stage && row.created <= start.time && Math.abs(end.time-start.time-m.ms) <= 5,'回合时间')
    const q = only(requests.filter(q=>q.client === m.client && q.model === m.model &&
      q.session === sha(m.session).slice(0,10) && q.at >= start.time && q.at <= end.time),'提示对应的原文')
    requireFact(!used.has(q.n) && m.state === 'done' && m.done && row.input.trim() && row.output.trim(),'原文完整性')
    used.add(q.n)
    const stream = events('delta',row.batch).filter(e=>e.data.id === row.id)
    requireFact(stream.length && stream.every((e,i)=>e.seq > start.seq && e.seq < end.seq &&
      e.data.actor === row.actor && e.data.size <= row.output.length && e.data.size >= (stream[i-1]?.data.size ?? 0)),'流式记录')
    // Codex includes cached tokens in input. Gemini reports them separately.
    requireFact([m.ms,m.tokens,m.cached,m.input,m.output].every(n=>Number.isSafeInteger(n) && n>=0) &&
      m.ms > 0 && m.tokens === m.input + m.output + (m.client==='gemini'?m.cached:0) && m.cached <= m.tokens,'用量口径')
    return {...row,at:q.at,end:end.time,resumed:q.resumed}
  }).sort((a,b)=>a.at-b.at)
  requireFact(used.size === requests.length && timeline.length === requests.length,'提示计数')
  const sessions = new Set()
  for (const row of timeline) {
    const sameCall = row.meta.stage === 'inspect'
    requireFact(sessions.has(row.meta.session) === (row.resumed || sameCall) && !(sameCall && row.resumed),'原生会话复用')
    sessions.add(row.meta.session)
  }
  requireFact(sessions.size === 9 && timeline.filter(r=>r.resumed).length === 8,'会话计数')
  return timeline
}

function verifyHandoffs(thread,batches,entries,timeline,events) {
  const manager = timeline.filter(r=>r.actor === 'manager')
  const switches = []
  const previous = new Map()
  let client = manager[0].meta.client, full = 0, gaps = 0
  for (const turn of manager) {
    const m = turn.meta, b = batches.find(b=>b.id === turn.batch)
    const last = previous.get(m.client)
    requireFact(!last || m.session === last.meta.session,'同客户端管家会话')
    if (client !== m.client) switches.push({before:client,client:m.client,cursor:turn.id})
    client = m.client
    const data = payload(turn)
    requireFact(data.request === entries.find(r=>r.id === b.user).input,'管家任务来源')
    if (m.stage==='manager' || client!==b.client) {
      const cursor = last?.id ?? 0
      const history = entries.filter(e=>e.actor==='manager' && e.batch!==b.id && e.id>cursor && e.id<turn.id)
        .slice(-16).filter(e=>e.kind==='user' || (e.meta.done && e.meta.visible)).slice(-8)
        .map(e=>({id:e.id,role:e.kind==='user'?'user':'manager',text:e.kind==='user'?e.input:(e.meta.summary ?? e.output)}))
      const facts = thread.memory.filter(f=>f.cursor>cursor && f.cursor<turn.id && f.batch!==b.id)
      if (history.length || facts.length) {
        requireFact(equal(data.handoff,{type:last?'补充缺口':'项目交接',facts,history}),'交接历史、记忆与补充范围')
        if (last) gaps++
        else full++
      } else requireFact(!data.handoff,'同会话重复交接')
    }
    previous.set(client,turn)
  }
  requireFact(client===thread.client && previous.size===2 && switches.length===4 &&
    equal(switches,events('switch').map(e=>e.data)) && full===2 && gaps===2,'管家切换记录')
  const [a,b,c] = manager
  requireFact(payload(a).request.includes(a.output) && b.output.includes(a.output) &&
    payload(b).request.includes(c.output) && a.meta.session===c.meta.session,'跨客户端问答')
  return {managerSessions:previous.size,switches:switches.length,contextTransfers:full,gapTransfers:gaps}
}

// Read only archived copies, never the original live project. The file and
// directory names are limited to the known synthetic exercise.
function snapshot(store,b,folder) {
  requireFact(/^[a-f0-9-]{36}$/.test(b.id),'批次目录')
  const root = join(store.root,'artifacts',b.id,folder)
  return readText(root,'index.html')
}
function verifyPublication(store,b,rows,events,previous) {
  const p = b.proposal, revision = p.revision
  const pub = store.publication(b.id), task = only(b.tasks,'开发角色')
  const f = only(p.files,'变更清单'), target = only(pub.files,'提交文件')
  const one = kind => only(events(kind,b.id),'审批与发布事件')
  const order = ['frozen','approval','authorized','verified'].map(one)
  requireFact(order.every((e,i)=>e.data.revision===revision && (!i || e.seq>order[i-1].seq)) &&
    b.decision?.allow === true && b.decision.revision===revision && b.verified?.revision===revision &&
    b.verified.count===1 && pub.batch===b.id && pub.revision===revision && pub.state==='verified' &&
    pub.command===b.decision.command && one('authorized').data.command===pub.command &&
    b.decision.time<=pub.started && pub.started<=b.verified.time && target.verified &&
    equal(b.observed,[{name:f.name,state:'verified'}]),'审批、发布与写后核验')
  const cmd = store.one('SELECT * FROM commands WHERE key=?',pub.command)
  requireFact(cmd && cmd.fingerprint===sha(JSON.stringify({op:'approve',thread:b.thread,batch:b.id,revision})) &&
    equal(JSON.parse(cmd.result),{batch:b.id,revision}),'审批幂等记录')
  requireFact(p.batch===b.id && p.number===1 && versionId(p)===revision && versionId({...p,files:pub.files})===revision &&
    p.inputs.count===b.sources.length && p.inputs.digest===sha(JSON.stringify(b.sources)) &&
    pub.inputs===p.inputs.digest && p.checks.length===1 && p.checks[0].name===f.name && p.checks[0].ok &&
    task.kind==='write' && f.actor===task.id && f.name==='index.html' && equal(task.outputs,p.files),'版本与开发证据')
  const source = only(b.sources,'源文件')
  const base = snapshot(store,b,'base')
  const file = snapshot(store,b,'review-1')
  const authored = snapshot(store,b,join('task-'+sha(task.id)+'-1','copy'))
  const write = rows.find(e=>e.id===task.call)
  const patch = only(structured(write.output).files,'开发提案')
  requireFact(source.name===f.name && source.identity===(previous?.stage ?? null) && source.hash===base.hash &&
    f.before===base.hash && base.text===(previous?.text ?? null) && file.hash===f.hash && authored.text===file.text &&
    Buffer.byteLength(file.text)===f.bytes && patch.path===f.name && editText(base.text,patch)===file.text &&
    payload(write).files[0].text===base.text,'存档副本与上下游版本')
  const review = b.reviewer, record = only(b.reviews,'审查次数')
  const request = payload(only(rows.filter(e=>e.meta.stage==='review'),'独立审查'))
  const checked = only(request.files,'审查文件')
  requireFact(review.kind==='review' && review.input===revision && record.revision===revision &&
    review.verdict==='pass' && record.verdict==='pass' && record.call===review.call && review.receipt===record.summary &&
    request.revision===revision && equal(request.checks,p.checks) && checked.version===f.hash &&
    checked.author===task.id && checked.text===file.text && checked.path===f.name,'指定版本独立审查')
  const end = rows.find(e=>e.id===b.answer)
  const proof = payload(end).delivery
  requireFact(equal(proof,{status:'written_and_verified',receipt:revision.slice(0,16),
    approvedAt:b.decision.time,verifiedAt:b.verified.time,
    changes:[{name:f.name,action:previous?'modified':'created',sha256:f.hash}]}) &&
    events('finish-only',b.id).every(e=>e.seq>one('verified').seq && e.data.receipt===proof.receipt) &&
    rows.every(e=>(e.meta.stage==='close')===(e.at>=b.verified.time)),'管家交付凭据')
  validateReport(structured(end.output),proof)
  return {text:file.text,hash:file.hash,stage:target.stage}
}

function verifyParallel(store,b,rows,events,previous) {
  const base = snapshot(store,b,'base'), source = only(b.sources,'只读来源')
  const read = rows.filter(e=>e.meta.stage==='read')
  const close = only(rows.filter(e=>e.meta.stage==='close'),'仅汇总回合')
  const report = only(events('report-only',b.id),'仅汇总指令')
  const again = only(events('receipt-rechecked',b.id),'重核回执')
  const failed = only(events('failed',b.id),'初始回执异常')
  const blocked = only(events('blocked',b.id),'初始汇总阻断')
  requireFact(!b.reviewer && !b.proposal && !store.publication(b.id) && read.length===3 &&
    b.tasks.length===3 && b.tasks.every(t=>t.kind==='read' && !t.depends.length && !t.outputs) &&
    source.identity===previous.stage && source.hash===previous.hash && base.text===previous.text &&
    read.every(e=>payload(e).files[0].text===previous.text),'三路只读版本')
  const first = Math.min(...read.map(e=>e.at)), start = Math.max(...read.map(e=>e.at))
  const overlap = Math.min(...read.map(e=>e.end))-start
  requireFact(overlap>0 && equal(report.data.records,b.tasks.map(t=>t.call)) &&
    failed.data.actor===again.data.id && failed.seq<blocked.seq && blocked.seq<again.seq &&
    again.seq<report.seq && again.time>=Math.max(...read.map(e=>e.end)) &&
    close.at>=report.time && rows.filter(e=>e.at>=report.time).length===1,'并行与仅汇总时序')
  const delivered = payload(close).receipts
  requireFact(delivered.length===3 && b.tasks.every(task=>{
    const item = delivered.find(r=>r.id===task.id)
    return item?.record===task.call && item.summary===structured(rows.find(r=>r.id===item.record).output).summary
  }),'全量只读回执交接')
  const long = only(b.tasks.filter(t=>t.longReceipt),'长回执')
  const full = delivered.find(r=>r.id===long.id).summary
  requireFact(again.data.call===long.call && again.data.seal===long.seal && full.length>1000 &&
    long.receipt.length<=1000 && long.receipt===archivedReceipt(full,long.call),'长回执保留')
  return {assistants:read.length,startSpreadMs:start-first,overlapMs:overlap,
    spanMs:Math.max(...read.map(e=>e.end))-first,sumTurnMs:usage(read).sumTurnMs,
    rechecked:1,reportOnly:1,fullSummaryChars:full.length,shortReceiptChars:long.receipt.length}
}

function audit(store) {
  requireFact(store.one('PRAGMA query_only').query_only===1 && store.one('PRAGMA quick_check').quick_check==='ok' &&
    !store.rows('PRAGMA foreign_key_check').length && !store.one('SELECT 1 FROM resource_locks'),'只读存档与锁')
  const thread = only(store.threads(),'单一工程')
  const temp = json('temp')
  const batches = store.batches(thread.id)
  requireFact(thread.path===temp.path && thread.folder===temp.folder && batches.length===8 &&
    batches.every(b=>b.thread===thread.id && b.folder===thread.folder && b.manager===thread.manager &&
      b.epoch===thread.epoch && !b.cancelled && !b.partialStop),'工程与管家任期')
  const entries = batches.flatMap(b=>store.entries(b.id)).sort((a,b)=>a.id-b.id)
  const journal = store.rows('SELECT * FROM journal ORDER BY seq').map(e=>({...e,data:JSON.parse(e.data)}))
  const events = (kind,batch) => journal.filter(e=>e.kind===kind && (!batch || e.batch===batch))
  requireFact(entries.length===26 && store.one('SELECT count(*) n FROM original').n===entries.length &&
    sha(JSON.stringify(entries.map(({id,kind,input,output})=>[id,kind,input,output])))===originalsDigest &&
    journal.every((e,i)=>e.seq===i+1 && e.thread===thread.id && (!i || e.time>=journal[i-1].time)) &&
    ['turn','dispatch','receipt','answered'].every(kind=>events(kind).length===18),'原文与事件留存')
  const timeline = matchRequests(entries.filter(e=>e.kind==='turn'),events)
  const bindings = store.rows('SELECT * FROM sessions')
  requireFact(bindings.length===9 && new Set(bindings.map(s=>JSON.parse(s.doc).id)).size===9 &&
    bindings.every(s=>{
      const record = JSON.parse(s.doc)
      const own = timeline.filter(e=>e.meta.session===record.id)
      return own.at(-1)?.id===record.cursor && own.every(e=>e.thread===s.thread && e.meta.client===s.client &&
        e.meta.model===record.model && s.actor===(e.actor==='manager'?'manager':e.batch+'/'+e.actor))
    }),'原生会话与角色绑定')
  const handoff = verifyHandoffs(thread,batches,entries,timeline,events)
  const rowsFor = b => timeline.filter(e=>e.batch===b.id)
  const roleOf = e => e.actor==='manager'?'manager':e.actor==='review'?'review':e.meta.stage
  for (const b of batches) {
    const user = only(entries.filter(e=>e.batch===b.id && e.kind==='user'),'用户原文')
    const rows = rowsFor(b)
    requireFact(user.id===b.user && user.input.trim() && user.actor==='manager' && user.thread===b.thread,'用户任务归属')
    if (!rows.length) {
      requireFact(b.state==='blocked' && !b.answer && !b.tasks.length && !store.publication(b.id),'发出提示前阻断')
      continue
    }
    const start = rows[0], end = rows.at(-1)
    requireFact(b.state==='done' && start.id===b.managerCall && start.meta.stage==='manager' &&
      b.session===start.meta.session && b.client===start.meta.client && b.answer===end.id && end.meta.visible &&
      end.meta.session===(b.reportSession ?? b.session) && end.meta.client===(b.reportClient ?? b.client) &&
      rows.every(e=>e.at>=b.created && e.end<=b.ended && e.thread===b.thread),'批次边界与管家回执')
    if (!b.tasks.length) continue
    const memory = only(thread.memory.filter(m=>m.batch===b.id),'唯一项目记忆')
    const answer = structured(end.output)
    requireFact(b.memory==='updated' && end.meta.stage==='close' && b.report===b.answer && answer?.answer?.trim() &&
      memory.cursor===b.answer && memory.text===answer.memory.trim() && memory.revision===b.verified?.revision &&
      memory.time>=end.end && memory.time<=b.ended,'收尾记忆与版本')
    const plan = structured(start.output)
    requireFact(plan.action==='plan' && equal(plan.tasks.map(t=>t.id),b.tasks.map(t=>t.id)),'派单依据')
    for (const task of [...b.tasks,b.reviewer].filter(Boolean)) {
      const calls = rows.filter(e=>e.actor===task.id)
      const row = calls.at(-1)
      const issued = only(events('issued',b.id).filter(e=>e.data.id===task.id),'一次派单')
      const accepted = only([...events('accepted',b.id),...events('receipt-rechecked',b.id)]
        .filter(e=>e.data.id===task.id),'一次有效回执')
      requireFact(valid(b,task) && row.id===task.call && task.attempt===1 && task.session!==b.session &&
        calls.every(e=>e.meta.client===task.client && e.meta.session===task.session &&
          e.meta.inputVersion===task.input && e.meta.attempt===task.attempt && e.at>=task.started && e.end<=task.ended) &&
        task.receipt===archivedReceipt(structured(row.output).summary,row.id) && accepted.data.seal===task.seal &&
        issued.data.input===task.input && issued.seq<accepted.seq,'独立助手与回执核验')
    }
  }
  const writes = batches.filter(b=>b.verified)
  requireFact(writes.length===2 && store.one('SELECT count(*) n FROM publications').n===2 &&
    thread.memory.length===3 && events('authorized').length===2 && events('verified').length===2,'正式写入次数')
  const first = verifyPublication(store,writes[0],rowsFor(writes[0]),events,null)
  const second = verifyPublication(store,writes[1],rowsFor(writes[1]),events,first)
  const before = first.text.split('\n'), after = second.text.split('\n')
  const changed = before.flatMap((line,i)=>line===after[i]?[]:[i+1])
  requireFact(before.length===after.length && changed.length===1,'单行变化')
  const replaced = only(timeline.filter(e=>e.meta.superseded),'原收尾保留')
  requireFact(!replaced.meta.visible && conflictingReport(structured(replaced.output)) &&
    events('finish-only',replaced.batch).some(e=>e.data.previous===replaced.id) &&
    thread.memory.every(m=>m.cursor!==replaced.id) && events('finish-only').length===5 &&
    events('memory-pending').length===4,'收尾重核及记忆替换')
  const parallel = verifyParallel(store,batches.at(-1),rowsFor(batches.at(-1)),events,second)
  const clients = Object.fromEntries(Object.keys(methods).map(key=>[key,usage(timeline.filter(e=>e.meta.client===key))]))
  const roles = Object.fromEntries(['manager','write','review','read'].map(key=>[key,usage(timeline.filter(e=>roleOf(e)===key))]))
  const total = usage(timeline)
  requireFact(clients.gemini.prompts===12 && clients.codex.prompts===6 && total.tokens===314794 &&
    total.cached===177693 && total.sumTurnMs===301717,'归档用量与耗时')
  return {ok:true,scope:'archive-only',total,clients,roles,
    spanMs:timeline.at(-1).end-timeline[0].at,
    sessions:bindings.length,resumed:timeline.filter(e=>e.resumed).length,
    projects:1,managers:1,...handoff,
    batches:batches.length,blockedBeforePrompt:batches.filter(b=>!rowsFor(b).length).length,
    verifiedPublications:writes.length,changedLines:changed.length,lineNumber:changed[0],
    memories:thread.memory.length,verifiedMemories:thread.memory.filter(m=>m.revision).length,
    closingPrompts:timeline.filter(e=>e.meta.stage==='close').length,supersededReports:1,
    finishOnlyCommands:events('finish-only').length,memoryPendingEvents:events('memory-pending').length,
    parallel,originals:entries.length,events:journal.length,streamEvents:events('delta').length}
}

try {
  directory(archive)
  const store = new Ledger(join(archive,'state'),{readOnly:true})
  try { console.log(JSON.stringify(audit(store),null,2)) }
  finally { store.close() }
} catch (error) {
  // SQLite/JSON error messages can include a local path or a text excerpt.
  console.error('存档核验未通过 · ' + (error instanceof Invalid ? error.message : '证据缺失、格式异常或不可读取'))
  process.exitCode = 1
}
