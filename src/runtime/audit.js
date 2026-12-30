import { join } from 'node:path'
import { check, file, sha } from '../common.js'

// Re-evaluate the task graph from the durable ledger before T05. This runs
// independently of the scheduler's in-memory ready queue.
export function checkReceipts(run, revision) {
  const events = run.events()
  const of = kind => events.filter(e => e.kind === kind)
  const sessions = of('session')
  const role = name => sessions.find(s => s.role === name)?.session
  check(sessions.length === 3 && new Set(sessions.map(s => s.session)).size === 3 &&
    role('manager') === run.manager, '角色会话不一致')
  const accepted = of('accepted')
  check(accepted.map(e => e.task).join() === 'T01,T02,T03,T04,T03,T04', '缺少有效回执')
  const plan = run.last('plan')
  check(accepted[0].session === run.manager &&
    accepted[0].evidence === sha(JSON.stringify({ developer: plan.developer, reviewer: plan.reviewer })) &&
    accepted[1].input === run.root_id && accepted[1].evidence === sha('empty:' + run.root_id), '任务单或目标版本不符')
  const reviews = of('review')
  check(reviews.length === 2 && reviews[0].verdict === 'return' && !reviews[0].checkPassed &&
    reviews[1].verdict === 'pass' && reviews[1].checkPassed && reviews[1].revision === revision, '复审记录不匹配')
  for (const [i, review] of reviews.entries()) {
    const author = accepted[2 + 2*i]
    const reviewer = accepted[3 + 2*i]
    const { verdict, summary, revision: hash } = review
    check(author.session === role('developer') && reviewer.session === role('reviewer') &&
      author.attempt === i+1 && reviewer.attempt === i+1 && review.version === i+1 &&
      author.input === (i ? reviews[0].revision : accepted[0].evidence) &&
      author.evidence === hash && reviewer.input === hash &&
      author.seq < review.seq && review.seq < reviewer.seq &&
      reviewer.evidence === sha(JSON.stringify({ verdict, revision: hash, summary })), '审查或返工凭据不匹配')
  }
  check(accepted.every(e => e.runId === run.id && e.epoch === run.epoch), '回执批次或任期不一致')
}

export function audit(run) {
  const all = run.events()
  const of = kind => all.filter(e => e.kind === kind)
  const verified = run.last('verified')
  check(verified && run.last('closed'), '本批尚未核验并收尾')
  const { revision } = verified
  checkReceipts(run, revision)
  const decisions = of('decision')
  const intent = of('intent')
  check(decisions.length === 1 && decisions[0].allow && decisions[0].revision === revision &&
    intent.length === 1 && intent[0].request === verified.request && of('verified').length === 1 &&
    of('proposal')[0].seq < decisions[0].seq && decisions[0].seq < intent[0].seq &&
    intent[0].seq < of('verified')[0].seq, '正式写入顺序或次数不符')
  const v1 = file(join(run.version(1), 'index.html'))
  const v2 = file(join(run.version(2), 'index.html'))
  check(sha(v1) === of('review')[0].revision && sha(v2) === revision &&
    v1.replace('#schedule-v0', '#schedule') === v2 && file(join(run.sample, 'index.html')) === v2, '样例或版本差异异常')
  const state = file(join(run.path, 'STATE.md'))
  check(state.includes(run.id) && state.includes(revision) && state.includes(run.last('closed').summary.trim()), '记忆不匹配')
  const prompts = of('prompt')
  const replies = of('reply')
  check(prompts.map(p => p.step).join() === 'plan,build,review,fix,review,close' && replies.length === 6 &&
    prompts.every((p, i) => p.seq === replies[i].promptSeq && p.session === replies[i].session &&
      p.session === of('session').find(s => s.role === p.role)?.session), '会话记录不完整')
  const sum = (rows, key) => rows.every(r => Number.isSafeInteger(r[key])) ? rows.reduce((n,r) => n + r[key], 0) : null
  const roles = of('session').map(({ role, model, session }) => {
    const rows = replies.filter(r => r.session === session)
    return { role, model, replies: rows.length, tokens: sum(rows, 'tokens'), ms: sum(rows, 'ms') }
  })
  return { id: run.id, mode: run.mode, revision, roles, tokens: sum(replies,'tokens'), responseMs: sum(replies,'ms'),
    elapsedMs: of('closed')[0].time - run.started, approvalMs: decisions[0].time - of('proposal')[0].time }
}
