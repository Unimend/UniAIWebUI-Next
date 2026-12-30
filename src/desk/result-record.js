import { check, sha } from '../common.js'
import { beginTask, shortReceipt, resultOf, structured, valid } from './plan.js'

function ticketMatches(ticket,b,job) {
  return ticket && ticket.batch === b.id && ticket.epoch === b.epoch &&
    ticket.id === job.id && ticket.attempt === job.attempt && ticket.input === job.input
}

function checkReader(task,b,source,issued) {
  if (task == null) return // The manager has no assistant task.
  const review = task.kind === 'review'
  const current = review ? b.reviewer : b.tasks.find(j => j.id === task.id)
  check(current && current.id === task.id && current.kind === task.kind &&
    b.state === (review ? 'reviewing' : 'working') &&
    current.status === 'running' && task.status === 'running' &&
    current.session && current.session !== b.session && current.session === task.session &&
    current.call && current.call === task.call &&
    current.client === task.client && b.allowed.includes(current.client) &&
    current.attempt === task.attempt && current.input === task.input &&
    ticketMatches(issued(current.id),b,current), '读取方的任务或尝试已失效')
  check(current.id !== source.id && (review || (current.depends.includes(source.id) && task.depends.includes(source.id))),
    '仅能读取直接上游的回执')
  // Reconstruct the reader's ticket on a throwaway copy with the existing
  // planner. Its input binds the exact upstream seals (or review revision).
  // No new task, dispatch, or evidence is written by this check.
  const expected = beginTask(b,{...current,status:'waiting',attempt:current.attempt-1})
  check(expected.input === current.input,'读取方的依赖或审查版本已改变')
}

// Offsets count Unicode code points across summary then details. Iterate
// without allocating a second full copy of a potentially very large result.
function page(summary,details,offset,length) {
  let total = 0
  function take(text) {
    let part = ''
    for (const ch of text) {
      if (total >= offset && total < offset + length) part += ch
      total++
    }
    return part
  }
  const text = take(summary)
  const extra = take(details)
  check(offset < total,'结果偏移超出范围')
  return { summary:text, ...(extra ? {details:extra} : {}), offset,
    ...(offset + length < total ? {next:offset + length} : {}), total }
}

// This is a narrow projection of a verified assistant turn. No prompt,
// proposal file, raw transport metadata or other response field is exposed.
export function readResult(store,t,b,task,id,{offset=0,length=16000}={}) {
  check(Number.isSafeInteger(id) && id > 0 && Number.isSafeInteger(offset) && offset >= 0 &&
    Number.isSafeInteger(length) && length > 0 && length <= 32000,'结果编号或分页范围无效')
  const active = store.thread(t.id)
  const current = store.batches(t.id,1)[0]
  check(active.id === t.id && active.folder && current && current.id === b.id && [b,current].every(run =>
    run.thread === t.id && run.folder === active.folder && run.manager === active.manager &&
    run.epoch === active.epoch && run.client === active.client && run.session === current.session &&
    run.reportClient === current.reportClient &&
    !run.cancelled && !run.partialStop && ['working','reviewing','closing'].includes(run.state)) &&
    active.epoch === t.epoch && active.manager === t.manager && active.folder === t.folder && active.client === t.client &&
    current.session && store.session(t.id,'manager',current.client)?.id === current.session,
    '结果不属于当前有效项目批次')
  if (current.reportClient && current.reportClient !== current.client) {
    check(current.allowed.includes(current.reportClient) && active.collaborators.includes(current.reportClient),
      '当前收尾客户端未获授权')
  }
  const source = current.tasks.find(j => j.call === id)
  const live = b.tasks.find(j => j.id === source?.id)
  check(source && live && ['read','write'].includes(source.kind) && source.sourceHash &&
    typeof source.role === 'string' && source.role.length <= 60 && source.role.trim() &&
    current.allowed.includes(source.client) && valid(current,source) && valid(b,live) &&
    source.seal === live.seal, '缺少本批已核验的助手结果')
  const events = store.rows(`SELECT kind,data FROM journal WHERE thread=? AND batch=?
    AND kind IN ('plan','issued','accepted','receipt-rechecked','receipt') ORDER BY seq DESC`,t.id,b.id)
    .map(e => ({...JSON.parse(e.data),kind:e.kind}))
  const plan = events.find(e => e.kind === 'plan')
  const issued = actor => events.find(e => e.kind === 'issued' && e.id === actor)
  check(plan && plan.review === Boolean(current.reviewer) && [current,b].every(run =>
    JSON.stringify(plan.tasks) === JSON.stringify(run.tasks.map(j => j.id))),
    '本批任务清单已失效')
  checkReader(task,current,source,issued)
  const proof = events.find(e => e.kind === 'receipt' && e.id === id && e.actor === source.id)
  const acceptance = events.find(e => ['accepted','receipt-rechecked'].includes(e.kind) && e.id === source.id)
  check(ticketMatches(issued(source.id),current,source) && ticketMatches(acceptance,current,source) &&
    acceptance.seal === source.seal && (acceptance.kind === 'accepted' ?
      acceptance.session === source.session : acceptance.call === id) &&
    proof?.sourceHash === source.sourceHash, '回执缺少匹配的派单或核验证据')
  const session = store.session(t.id,b.id + '/' + source.id,source.client)
  check(session && session.id && session.id === source.session && session.cursor === id &&
    session.id !== current.session && ![...current.tasks,current.reviewer].some(j =>
      j && j !== source && j.session === session.id), '助手结果会话不符')
  const row = store.entry(id)
  const meta = row?.meta
  check(meta && typeof row.output === 'string' && row.id === id && row.thread === t.id && row.batch === b.id && row.actor === source.id &&
    row.kind === 'turn' && meta.state === 'done' && meta.done === true && meta.session === session.id &&
    meta.client === source.client && meta.attempt === source.attempt && meta.inputVersion === source.input &&
    [source.kind,'inspect','supplement'].includes(meta.stage) && sha(row.output) === source.sourceHash,
    '助手原文、版本或尝试编号不符')
  // Old accepted structured results may have additional fields. Project
  // only their summary and read-only details, even for historical output.
  const parsed=structured(row.output)
  const result = typeof parsed?.summary==='string' ? parsed : resultOf(source.kind,row.output)
  check(typeof result?.summary === 'string' && shortReceipt(result.summary,id) === source.receipt,
    '回执与原始结论不符')
  const details = source.kind === 'read' && typeof result.details === 'string' ? result.details : ''
  return {id,role:source.role,...page(result.summary,details,offset,length)}
}
