import { check, sha } from '../common.js'

// Tasks and sessions have different identities. One author owns both attempts.
// A downstream task can only reference accepted evidence, never a notification.
export class Scheduler {
  constructor(run) {
    this.run = run
    this.pending = new Map()
    this.accepted = new Map()
  }

  issue(task, session, input) {
    const deps = { T01: [], T02: ['T01'], T03: ['T01', 'T02'], T04: ['T01', 'T02', 'T03'] }[task]
    check(Array.isArray(deps) && session && input, '任务单不完整')
    check(!this.pending.has(task) && !this.accepted.has(task), '重复领取')
    for (const dep of deps) check(this.accepted.has(dep), '缺少有效前置回执 ' + dep)
    if (task === 'T04') check(this.accepted.get('T03').evidence === input, '审查版本与开发回执不一致')
    const attempt = this.run.events().filter(e => e.kind === 'issued' && e.task === task).length + 1
    const ticket = { runId: this.run.id, epoch: this.run.epoch, task, attempt, session, input }
    this.pending.set(task, { ...ticket })
    this.run.record('issued', { ...ticket, deps })
    return ticket
  }

  accept(ticket, evidence) {
    const task = ticket.task
    const pending = this.pending.get(task)
    check(pending && Object.keys(pending).every(k => pending[k] === ticket[k]), '无效、过期或重复回执')
    check(typeof evidence === 'string' && evidence.length > 0, '缺少证据')
    const receipt = { ...pending, evidence: sha(evidence) }
    this.run.record('accepted', receipt)
    this.pending.delete(task)
    this.accepted.set(task, receipt)
    return receipt
  }

  returnToAuthor() {
    check(this.run.last('review')?.verdict === 'return' && this.accepted.has('T04'), '未退回')
    for (const key of ['T03', 'T04']) this.accepted.delete(key)
  }
}
