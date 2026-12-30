import {connectActor} from './client-roots.js'
import {check} from '../common.js'
import {uuid} from './ledger.js'
import {activeSummary,initSummaries,recoverSummaries,runSummary,startSummary,summaryState} from './stage-summary.js'
import {transcript} from './transcript.js'
import {pendingDelivery} from './handoff.js'

export class StageService {
  constructor(host) {
    this.host=host
    this.running=new Map()
    initSummaries(host.store)
    recoverSummaries(host.store)
  }
  schedule(t,{digest,client,checked}) {
    const {store}=this.host
    check(client===t.client && !pendingDelivery(store,t.id,client),'请先核对原客户端和本次额外用量')
    this.host.validateClient(client)
    const scope=transcript(store,t)
    const last=summaryState(store,t,scope).jobs[0]
    if (last && last.state!=='done' && last.usage.calls)
      check(checked===last.id,'上次阶段摘要已中断，请先核对额外调用记录')
    const job=startSummary(store,t,scope,{id:uuid(),client,digest})
    return {id:job.id,activate:()=>this.start(t,scope,job)}
  }
  cancel(t,id) {
    const task=this.running.get(id)
    check(task && activeSummary(this.host.store,t.id)?.id===id,'摘要任务已经结束或不属于该对话')
    return ()=>task.controller.abort()
  }
  start(t,scope,job) {
    const {store,broker}=this.host
    const controller=new AbortController()
    const signal=controller.signal
    const current=()=>{
      const thread=store.thread(t.id)
      return {thread,scope:transcript(store,thread)}
    }
    const seen=new Set()
    const ask=async (prompt,index)=>{
      // No manager resume, no native compaction or project tools. Each
      // chunk has a separate temporary session, carried only by its prompt.
      const {session,verify}=await connectActor(broker,t,job.id+'/summary/'+index,job.client,undefined,signal)
      try {
        signal.throwIfAborted()
        check(session.id && !seen.has(session.id) && !store.one(
          "SELECT 1 FROM original WHERE kind='turn' AND json_extract(meta,'$.client')=? AND json_extract(meta,'$.session')=? LIMIT 1",job.client,session.id),
          '阶段摘要必须使用独立会话')
        seen.add(session.id)
        verify()
        const result=await session.ask(prompt,{signal,onText(){},step:'stage-summary',data:{index}})
        verify()
        return {...result,model:result.model??session.model}
      } finally {
        try {if (session.release) await session.release(); else session.close()}
        catch {session.close()}
      }
    }
    const promise=runSummary(store,t,scope,job,{ask,current,signal}).finally(()=>this.running.delete(job.id))
    this.running.set(job.id,{controller,promise})
  }
  async close() {
    for (const task of this.running.values()) task.controller.abort()
    await Promise.allSettled([...this.running.values()].map(task=>task.promise))
  }
}
