import { check } from '../common.js'
import { ready, valid } from './plan.js'

// Only schedules tasks and enforces their dependencies. The manager decides
// what to do with failed receipts, and whether to work while a wave runs.
export class TaskPool {
  constructor(run) {
    this.run=run
    this.running=new Map()
  }
  alive() {
    this.run.signal.throwIfAborted()
    if (this.run.b.strategy==='manager') check(!this.run.b.partialStop,'用户已停止指定助手，未提交工程变更')
    check(!this.run.b.notes.some(n=>n.status==='uncertain'),'补话送达状态不明，已暂停核对')
    if (this.error) throw this.error
  }
  fill() {
    const {run}=this
    this.alive()
    const {b}=run
    for (const t of b.tasks) {
      if (t.status==='waiting' && t.depends.some(id=>['stopped','blocked','failed'].includes(run.job(id)?.status))) {
        t.status='blocked'
        t.error='缺少前置任务回执'
        run.store.save(b,'dependency-blocked',{actor:t.id})
      }
      if (this.running.size>=4 || !ready(b,t)) continue
      const job=run.task(t).catch(error=>{ this.error=error }).finally(()=>this.running.delete(t.id))
      this.running.set(t.id,job)
    }
  }
  async wait(mode) {
    this.fill()
    if (mode==='none') return
    while (this.running.size) {
      await Promise.race(this.running.values())
      this.fill()
      if (mode==='next') break
    }
    // A blocked chain may be listed in reverse order.
    if (!this.running.size) {
      for (const job of this.run.b.tasks.filter(t=>t.status==='waiting')) {
        job.status='blocked'
        job.error='前置任务未完成'
        this.run.store.save(this.run.b,'dependency-blocked',{actor:job.id})
      }
    }
    this.alive()
  }
  unresolved() {
    return this.run.b.tasks.filter(job=>!valid(this.run.b,job))
  }
  async stop(ids) {
    const {run}=this
    for (const id of ids) {
      const job=run.job(id)
      if (job.status==='running') {
        job.status='stopping'
        run.workers.get(id)?.abort()
      } else if (job.status==='waiting') {
        job.status='stopped'
        job.ended=Date.now()
      }
    }
    await Promise.allSettled(ids.map(id=>this.running.get(id)).filter(Boolean))
    this.alive()
  }
  async drain() {
    for (const id of this.running.keys()) this.run.workers.get(id)?.abort()
    await Promise.allSettled(this.running.values())
  }
}
