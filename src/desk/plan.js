import { check, sha } from '../common.js'
import { checkPaths, relativeName } from '../executor/files.js'
import { currentInputs } from '../executor/manager-proof.js'
import { receiptHash } from '../executor/publish.js'

export function concise(value, label = '回执', limit = Infinity) {
  check(typeof value === 'string' && value.trim() && value.length <= limit, label + '缺失或过长')
  return value.trim()
}

export function structured(text) {
  const raw = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/```$/, '').trim()
  try { return JSON.parse(raw) } catch { return null }
}

// A read-only worker can finish in the client's native text/Markdown format.
// A control message, malformed tool JSON, or a file change is never a report.
export function resultOf(kind,raw) {
  const result=structured(raw)
  if (kind!=='read') return result
  if (result && !result.action && !result.files && typeof result.summary==='string') return result
  // A count, a Boolean verdict, or a quoted value is an ordinary answer.
  // JSON parsing alone must not promote it to a control envelope.
  if (['number','boolean','string'].includes(typeof result) && raw.trim()) return {summary:raw}
  check(!result && !/^\s*(?:\{|```json\b)/i.test(raw) && raw.trim(), '只读助手未返回有效结论')
  return {summary:raw}
}

// This excerpt is for lists and for a fallback reference when an entire
// group of results won't fit in the next prompt. Never a validity check.
export function shortReceipt(summary, id) {
  check(typeof summary === 'string' && summary.trim(), '缺少助手回执')
  const text=summary.trim()
  if (text.length <= 480) return text
  return text.slice(0,300).toWellFormed() + '\n…〔完整回执 #' + id + '〕…\n' + text.slice(-140).toWellFormed()
}

function clientFor(b, chosen) {
  const id = chosen && chosen !== 'same' ? chosen : b.client
  check(b.allowed.includes(id), '项目未启用该协作客户端 · ' + id)
  return id
}

// paths is input to a worker. returns is a projection for the manager only.
// It never grants read access or changes what is kept in the original record.
function returnPolicy(spec) {
  const rule=spec.returns
  check(rule && typeof rule==='object' && !Array.isArray(rule) &&
    Object.keys(rule).every(k=>['summary','files'].includes(k)) &&
    [undefined,'short','full','none'].includes(rule.summary),'回传格式无效，summary 可选 short、full 或 none')
  const files=rule.files===undefined?[]:rule.files
  check(Array.isArray(files) && files.length<=12 && (!files.length || spec.kind==='write'),
    '仅开发助手能回传自己的候选文件，最多 12 个')
  checkPaths(files)
  return {summary:rule.summary??'short',files:[...files]}
}

// A fresh wave may follow completed or in-flight work. Retired ids remain
// reserved so a new session can never be mistaken for an old receipt.
export function buildTasks(specs,b,t,existing=[]) {
  check(t.path, '独立对话没有工程权限')
  const seen = new Set(['manager','review','uniai-approval',...existing.map(j=>j.id),...(b.retiredTasks??[]).map(j=>j.id)])
  check(Array.isArray(specs) && specs.length && specs.length + seen.size - 3 <= 24, '任务单数量无效或已达到本批 24 位助手上限')
  const tasks = specs.map(spec => {
    check(/^[a-zA-Z][a-zA-Z0-9_-]{0,31}$/.test(spec.id) && !seen.has(spec.id) && typeof spec.id === 'string', '助手编号无效或重复')
    seen.add(spec.id)
    check(['read','write'].includes(spec.kind), '任务权限必须为读取或副本开发')
    check(spec.kind !== 'write' || t.permission === 'confirm', '该项目目前只允许读取')
    check(Array.isArray(spec.depends ?? []) && Array.isArray(spec.paths ?? []), '依赖或路径列表无效')
    const paths = [...new Set(spec.paths ?? [])].map(relativeName)
    check(paths.length <= 32, '任务引用文件过多')
    return { id:spec.id, kind:spec.kind, role:concise(spec.role,'角色',60), brief:concise(spec.brief,'任务说明',4000),
      client:clientFor(b,spec.client), depends:[...new Set(spec.depends ?? [])], paths, status:'waiting', attempt:0,
      ...(spec.returns!==undefined?{returns:returnPolicy(spec)}:{}) }
  })
  for (const task of tasks) {
    const need = new Set(task.depends)
    for (const id of need) {
      const dep = tasks.find(item => item.id === id) ?? existing.find(item=>item.id===id)
      check(dep && dep !== task, '任务存在循环依赖或未知编号')
      for (const upstream of dep.depends) need.add(upstream)
    }
    task.ancestors = [...need]
  }
  return tasks
}

export function makeReviewer(b,tasks,options) {
  return {
    id:'review', kind:'review', role:concise(options?.role || '审查助手','角色',60),
    client:clientFor(b,options?.client), brief:concise(options?.brief || '只读检查变更是否满足用户需求、是否遗漏依赖及是否引入错误。','审查说明',4000),
    status:'waiting', depends:tasks.map(t => t.id), attempt:0
  }
}

export function buildPlan(plan,b,t) {
  const tasks=buildTasks(plan.tasks,b,t)
  const reviewer=tasks.some(t=>t.kind==='write')?makeReviewer(b,tasks,plan.review):null
  return { tasks, reviewer, description:shortReceipt(plan.summary || '已安排 ' + tasks.length + ' 项工作',b.managerCall) }
}

export function valid(b, task) {
  return task?.status === 'done' && (task.retired || currentInputs(b,task)) && task.seal === receiptHash(b, task)
}
export function ready(b, task) {
  return task.status === 'waiting' && task.depends.every(id => valid(b, b.tasks.find(t => t.id === id)))
}
export function beginTask(b, task) {
  check(ready(b, task), '依赖缺失或任务已被领取')
  const parents = task.depends.map(id => b.tasks.find(t => t.id === id))
  if (b.strategy==='manager' && task.kind!=='review') {
    const chosen=b.author?.outputs.filter(f=>task.paths.includes(f.name))
    if (chosen?.length) task.managerInputs=chosen.map(({name,actor,attempt,hash})=>({name,actor,attempt,hash}))
    else delete task.managerInputs
  }
  task.attempt++
  task.input = task.kind === 'review' ? b.proposal.revision :
    sha(JSON.stringify([b.id, b.epoch, task.id, task.brief, task.attempt, task.fix, parents.map(t => t.seal),
      ...(task.managerInputs?[task.managerInputs]:[]),...(task.returns?[task.returns]:[])]))
  task.status = 'running'
  task.started = Date.now()
  delete task.error
  delete task.ended
  delete task.seal
  delete task.sourceHash
  return { batch:b.id, id:task.id, attempt:task.attempt, epoch:b.epoch, input:task.input }
}
export function assertAttempt(b, task, ticket) {
  check(!b.cancelled && task.status === 'running' && ticket.batch === b.id && ticket.id === task.id &&
    ticket.epoch === b.epoch && ticket.attempt === task.attempt && ticket.input === task.input,
    '过期或重复的任务回执')
}
export function acceptTask(b, task, ticket, summary) {
  assertAttempt(b, task, ticket)
  task.receipt = shortReceipt(summary,task.call)
  task.longReceipt = task.receipt !== summary.trim()
  task.status = 'done'
  task.ended = Date.now()
  task.seal = receiptHash(b, task)
  delete task.fix
}

export function rework(b, owners, reason) {
  check(b.reviewer && b.reviewer.verdict === 'return', '审查没有退回该版本')
  check(owners.length && owners.every(id => b.tasks.some(t => t.id === id && t.kind === 'write')), '需指定被退回的原作者')
  for (const t of b.tasks) {
    const direct = owners.includes(t.id)
    if (!direct && !t.ancestors.some(id => owners.includes(id))) continue
    t.status = 'waiting'
    t.fix = direct ? (reason instanceof Map ? reason.get(t.id) : reason) : '上游结果已改变，请复核依赖后更新本任务。'
    delete t.seal
  }
  b.reviewer.status = 'waiting'
  delete b.reviewer.seal
  b.state = 'working'
}
