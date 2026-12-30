import {check,sha} from '../common.js'
import {valid,resultOf} from './plan.js'
import {pastDelivery} from './delivery.js'

// Never expose an internal prompt, raw proposal, tool arguments or discarded
// response. Reconstruct visible work from the original and its acceptance.
const conflict='回执原文与验收版本不符'
function evidence(store,b) {
  const events=store.rows(`SELECT kind,data FROM journal WHERE batch=? AND thread=?
    AND kind IN ('issued','receipt','accepted','receipt-rechecked') ORDER BY seq`,b.id,b.thread)
  const tickets=new Map(),receipts=new Map(),accepted=[]
  for (const e of events) {
    const item=JSON.parse(e.data)
    if (e.kind==='issued') tickets.set(item.id+'/'+item.attempt,item)
    else if (e.kind==='receipt') receipts.set(item.id,item)
    else accepted.push(item)
  }
  return {tickets,receipts,accepted}
}
function owned(store,t,b,id,actor,kind) {
  const row=store.entry(id)
  check(row.thread===t.id && row.batch===b.id && row.id===id && row.kind===kind && row.actor===actor,conflict)
  return row
}

export function assistantWork(store,t,b,{partial=false}={}) {
  const {tickets,receipts,accepted}=evidence(store,b)
  const work=[]
  for (const job of [...b.tasks,...(b.retiredTasks??[]),b.reviewer].filter(Boolean)) {
    const optional=job.retired || (b.strategy==='manager' && !b.verified && !!b.answer)
    if ((partial || optional) && !valid(b,job)) continue
    check(valid(b,job) && job.sourceHash && b.allowed.includes(job.client),conflict)
    let current=false
    for (const item of accepted.filter(e=>e.id===job.id)) {
      const last=job.attempt===item.attempt
      if (!last && !item.call) continue // Older releases lack a pointer to superseded attempts.
      const call=item.call??job.call
      const ticket=tickets.get(item.id+'/'+item.attempt)
      const entry=owned(store,t,b,call,job.id,'turn')
      const m=entry.meta
      const receipt=receipts.get(call)
      check(ticket && item.batch===b.id && item.epoch===b.epoch && ticket.batch===b.id && ticket.epoch===b.epoch &&
        ticket.input===item.input && m.inputVersion===ticket.input && m.attempt===ticket.attempt &&
        m.done && m.state==='done' && !m.superseded && m.session===job.session && m.client===job.client &&
        (!item.session || item.session===m.session) && receipt?.actor===job.id &&
        receipt.sourceHash===sha(entry.output) && (!item.sourceHash || item.sourceHash===receipt.sourceHash),conflict)
      if (last) {
        check(!current && call===job.call && job.input===item.input && job.seal===item.seal &&
          job.sourceHash===receipt.sourceHash,conflict)
        current=true
      } else {
        check(item.attempt<job.attempt && item.sourceHash && item.kind===job.kind && item.client===job.client &&
          item.role===job.role && item.seal,conflict)
      }
      const result=resultOf(job.kind,entry.output)
      check(typeof result?.summary==='string' && result.summary.trim(),conflict)
      const text=[result.summary,job.kind==='read' && typeof result.details==='string'?result.details:''].filter(Boolean).join('\n')
      work.push({id:call,actor:job.id,role:job.role,kind:'receipt',task:job.kind,attempt:item.attempt,current:current && !job.retired,
        ...(job.kind==='review'?{verdict:last?job.verdict:item.verdict,revision:item.input}:{}),text})
    }
    check(current,conflict)
  }
  return work
}

// Only hashes and references are stored. The work is rebuilt for an authorized
// lookup even when the current project is already many revisions ahead.
export function projectWork(store,t,b) {
  const items=b.tasks?.length || b.reviewer || b.retiredTasks?.length?assistantWork(store,t,b):[]
  const actorOf=id=>id==='manager'?{role:'管家',session:b.session,client:b.client}:
    [...b.tasks,...(b.retiredTasks??[]),b.reviewer].find(j=>j?.id===id)
  for (const n of b.notes) {
    if (n.status!=='delivered' || n.actor==='manager') continue
    const note=owned(store,t,b,n.id,n.actor,'note')
    const job=actorOf(n.actor)
    const call=owned(store,t,b,n.call,n.actor,'turn')
    check(job && call.meta.done && call.meta.state==='done' && !call.meta.superseded &&
      job.session===call.meta.session && job.client===call.meta.client,conflict)
    items.push({id:n.id,actor:n.actor,role:'user',kind:'note',recipient:job.role,text:note.input})
  }
  for (const r of store.rows("SELECT id,actor,output,meta FROM original WHERE thread=? AND batch=? AND kind='progress' ORDER BY id",t.id,b.id)) {
    const meta=JSON.parse(r.meta)
    const job=actorOf(r.actor)
    const call=owned(store,t,b,meta.call,r.actor,'turn')
    const m=call.meta
    if (!m.done || m.superseded || m.state!=='done' || !job || m.client!==job.client || m.session!==job.session) continue
    check(m.client===meta.client && m.attempt===meta.attempt && m.stage===meta.stage,conflict)
    items.push({id:r.id,actor:r.actor,role:r.actor==='manager'?'manager':job.role,kind:'progress',
      note:'过程记录，不能作为最终结论',text:r.output})
  }
  const delivery=b.verified?pastDelivery(store,t,b):undefined
  const work={items:items.sort((a,b)=>a.id-b.id),delivery}
  const hash=sha(JSON.stringify([t.id,b.id,work]))
  return {...work,hash}
}

export function checkedWork(store,t,b) {
  const work=projectWork(store,t,b)
  const seal=store.one("SELECT data FROM journal WHERE thread=? AND batch=? AND kind='context-sealed' ORDER BY seq DESC LIMIT 1",t.id,b.id)
  const saved=seal && JSON.parse(seal.data).work
  if (saved || b.historySeal) check(saved===work.hash && b.historySeal===work.hash,'历史工作记录已变化，无法按原授权读取')
  return work
}
