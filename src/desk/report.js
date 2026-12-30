import { check, sha } from '../common.js'
import { checkSources } from '../executor/workspace.js'
import { valid, resultOf, acceptTask } from './plan.js'

// Restore a report from completed read-only turns. This cannot dispatch any
// assistant, approve a proposal, recover an unknown tool result, or publish.
export function canSummarize(store,t,b) {
  if (!['blocked','interrupted'].includes(b.state) || !b.tasks.length) return false
  try {
    validateReportInputs(store,t,structuredClone(b))
    return true
  } catch { return false }
}

function validateReportInputs(store,t,b) {
  check(store.batches(t.id,1)[0]?.id===b.id && b.thread===t.id && b.folder===t.folder &&
    b.manager===t.manager && b.epoch===t.epoch && b.client===t.client && b.session &&
    store.verifiedSession(t,'manager',b.client)?.id===b.session,
    '只能汇总当前项目和管家最近一批的回执')
  check(['blocked','interrupted'].includes(b.state) && !b.partialStop && !b.cancelled &&
    !b.verified && !b.decision && !b.reportClient && b.allowed.includes(b.client) &&
    !b.author && !b.draftAttempt && !b.retiredTasks?.some(j=>j.kind==='write') &&
    !b.reviewer && !b.proposal && !store.publication(b.id) && b.tasks.length &&
    b.tasks.every(task=>task.kind==='read') && b.notes.every(n=>n.status==='delivered'),
    '仅允许汇总完整的只读批次')
  const request=store.entry(b.user)
  const received=store.one("SELECT data FROM journal WHERE thread=? AND batch=? AND kind='received'",t.id,b.id)
  const planned=store.one("SELECT data FROM journal WHERE thread=? AND batch=? AND kind='plan'",t.id,b.id)
  const plan=planned && JSON.parse(planned.data)
  check(received && JSON.parse(received.data).id===request.id && request.thread===t.id &&
    request.batch===b.id && request.actor==='manager' && request.kind==='user', '缺少原始请求或项目不符')
  check(plan && plan.review===false && JSON.stringify(plan.tasks)===JSON.stringify(b.tasks.map(job=>job.id)),
    '任务单与原始派单不一致')
  checkSources(t,b)
  const records = store.rows("SELECT data FROM journal WHERE batch=? AND kind='receipt' ORDER BY seq",b.id)
    .map(e=>JSON.parse(e.data))
  const tickets = store.rows("SELECT data FROM journal WHERE batch=? AND kind='issued' ORDER BY seq DESC",b.id)
    .map(e=>JSON.parse(e.data))
  const issuedSources = store.rows("SELECT data FROM journal WHERE batch=? AND kind='dispatch' ORDER BY seq DESC",b.id)
    .map(e=>JSON.parse(e.data)).find(item=>item.sourceSet)
  check(issuedSources && issuedSources.sourceSet===sha(JSON.stringify(b.sources)), '派单的源文件证据不完整')
  const checked = []
  const seen = new Set([b.session])
  for (const task of b.tasks) {
    const issued=tickets.find(e=>e.id===task.id)
    check(issued && issued.batch===b.id && issued.attempt===task.attempt && issued.epoch===b.epoch &&
      issued.input===task.input && task.paths.every(path=>b.sources.some(s=>s.name===path)),
      '派单记录缺失或任务输入已改变')
    const s=store.verifiedSession(t,b.id+'/'+task.id,task.client)
    check(s && s.id===task.session && s.cursor===task.call && !seen.has(s.id) &&
      b.allowed.includes(task.client), '未收到此助手的独立完整回执')
    seen.add(s.id)
    const row=store.entry(task.call)
    check(row.thread===t.id && row.batch===b.id && row.actor===task.id && row.kind==='turn' &&
      row.meta.state==='done' && row.meta.done && row.meta.attempt===task.attempt &&
      row.meta.session===s.id && row.meta.client===task.client && row.meta.inputVersion===task.input,
      '原文的版本、角色或尝试编号与本批不符')
    const evidence=records.find(r=>r.id===task.call && r.actor===task.id)
    check(evidence?.sourceHash && sha(row.output)===evidence.sourceHash &&
      task.sourceHash===evidence.sourceHash, '缺少原文核验记录或回执内容已改变')
    if (task.status==='done') {
      check(valid(b,task),'原回执核验失败')
      continue
    }
    check(['failed','interrupted'].includes(task.status),'缺失或已取消的任务不能汇总')
    const result=resultOf('read',row.output)
    check(result && !result.action && !result.files && typeof result.summary==='string','需要明确的只读回执')
    const end=task.ended
    task.status='running'
    acceptTask(b,task,issued,result.summary)
    if (end) task.ended=end
    delete task.error
    checked.push({...issued,call:row.id,seal:task.seal})
  }
  check(b.tasks.every(task=>valid(b,task)), '缺少有效只读回执')
  return checked
}

export function resumeReport(store,t,b) {
  const checked=validateReportInputs(store,t,b)
  for (const evidence of checked) store.event(t.id,b.id,'receipt-rechecked',evidence)
  b.state='closing'
  delete b.error
  delete b.ended
  store.save(b,'report-only',{records:b.tasks.map(task=>task.call)})
}
