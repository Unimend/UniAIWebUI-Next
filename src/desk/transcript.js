import { check,sha } from '../common.js'
import { ownsBinding } from './client-roots.js'
import {projectWork} from './project-history.js'
import { structured } from './plan.js'

// This view is deliberately narrower than Ledger.entries. A prompt may
// contain other history, documents and draft plans. Only the visible,
// accepted exchange may cross the boundary into a different client.
const visible = s => String(s??'').split('\0',1)[0].toWellFormed()
export const digest = value => sha(JSON.stringify(value))
export const identityOf = t => digest([t.id,t.folder??null,t.manager,t.epoch,'manager'])
export const accessOf = t => t.access ?? {key:identityOf(t),line:identityOf(t),since:0,cut:0,grants:[]}
export const memoryAllowed = (access,entry) =>
  (!access.thread || entry.scope===undefined || entry.scope===access.thread) &&
  (entry.version>access.cut || access.grants.includes(entry.version))

export function deliveryText(row) {
  if (row?.kind!=='turn' || row.meta?.independent && !row.meta?.handoff) return ''
  try {
    const data=JSON.parse(row.input.split('\n').at(-1))
    return typeof data.handoff?.text==='string' ? data.handoff.text : ''
  } catch { return '' }
}

function part(store,b,id,kind) {
  const r=store.entry(id)
  check(r.thread===b.thread && r.batch===b.id && r.actor==='manager' && r.kind===kind,
    '原文编号与项目、角色或批次不匹配')
  return r
}

export function exchange(store,t,b,number) {
  if (!b.answer || b.thread!==t.id || b.manager!==t.manager || b.folder!==t.folder || b.epoch!==t.epoch) return null
  const approved=part(store,b,b.answer,'turn')
  const m=approved.meta
  if (!m.done || m.state!=='done' || !m.visible || m.superseded || !approved.output.trim()) return null
  const user=part(store,b,b.user,'user')
  const result=t.path ? structured(approved.output) : null
  const answer=visible(typeof result?.answer==='string'?result.answer:approved.output)
  const input=visible(user.input)
  if (!input.trim() || !answer.trim()) return null
  const notes=[],source=[b.user]
  for (const n of b.notes) {
    if (n.actor!=='manager' || n.status!=='delivered') continue
    const note=part(store,b,n.id,'note')
    if (n.call) {
      const sent=part(store,b,n.call,'turn')
      check(sent.meta.done && !sent.meta.superseded,'已送达补话的原始回合不符')
    }
    source.push(n.id)
    notes.push(visible(note.input))
  }
  source.push(approved.id)
  const hash=digest([identityOf(t),b.id,source,input,notes,answer,m.client,m.session,sha(approved.output),...(b.historySeal?[b.historySeal]:[])])
  return {id:b.id,number,input,answer,notes,source,hash,client:m.client,session:m.session,
    user:b.user,cursor:approved.id,proof:b.contextProof,...(b.memory==='skipped'?{memorySkipped:true}:{})}
}

// Number by original acceptance order, including equal timestamps. A limited
// carry never turns into permission to look up the surrounding exchanges.
export function approvedPrefix(rows) {
  return {through:rows.at(-1)?.user??0,hash:digest(rows.map(row=>[row.id,row.hash]))}
}

// A pending memory edit is not a completed exchange. Its user messages
// remain searchable without promoting a draft, tool output or delivery.
// Keep them outside transcript() so existing round numbers, summaries
// and return proofs never change. Only hashes cross a full approval.
export function pendingOriginals(store,t) {
  const access=accessOf(t)
  if (!t.path || access.since<0) return []
  const approved=new Map(access.pending??[])
  const rows=[]
  for (const {doc} of store.rows("SELECT doc FROM batches WHERE thread=? AND state='memory-pending'",t.id)) {
    const b=JSON.parse(doc)
    if (b.thread!==t.id || b.folder!==t.folder || b.epoch!==t.epoch || b.manager!==t.manager ||
        !b.route?.accepted || !b.session || !(b.user>=access.since) || b.cancelled || b.partialStop) continue
    const items=[]
    const append=(id,kind)=>{
      const text=visible(part(store,b,id,kind).input)
      if (text.trim()) items.push({id,actor:'manager',role:'user',kind,text,
        status:'memory-pending',note:'用户原话，管家收尾未完成，执行结果需单独核对'})
    }
    append(b.user,'user')
    for (const n of b.notes) {
      if (n.actor!=='manager' || n.status!=='delivered' || !n.call) continue
      const {meta}=part(store,b,n.call,'turn')
      if (meta.done && !meta.superseded && meta.session===b.session && meta.client===b.client) append(n.id,'note')
    }
    const hash=digest([identityOf(t),b.id,b.user,b.client,b.session,items])
    if (approved.has(b.id)) check(approved.get(b.id)===hash,'已确认的待收尾用户原文发生变化')
    else if (b.client!==(access.recipient??t.client)) continue
    if (items.length) rows.push({id:b.id,user:b.user,hash,items})
  }
  return rows
}

export function transcript(store,t,{preview=false}={}) {
  const access=accessOf(t)
  check(!access.thread || access.thread===t.id && access.identity===identityOf(t),'对话授权域已变化，请核对项目和管家')
  const carry=new Map((access.carry??[]).map(r=>[r.id,r.hash]))
  const records=store.rows(`SELECT doc FROM batches WHERE thread=? AND state='done'
      ORDER BY json_extract(doc,'$.user'),rowid`,t.id)
  const rows=[]
  let number=0
  for (const item of records) {
    const b=JSON.parse(item.doc)
    number++
    if (b.user<access.since && !carry.has(b.id)) continue
    const row=exchange(store,t,b,number)
    if (!row) continue
    if (carry.has(b.id)) {
      check(row.hash===carry.get(b.id),'已授权的原文版本发生变化')
      carry.delete(b.id)
    }
    rows.push(row)
  }
  check(carry.size===0,'已授权的部分问答不再可用')
  // Complete handoffs can retain a large prefix. Bind it by content
  // without copying the transcript or approving any later mutations.
  const approved=access.approved
  const changed=!!approved && approved.hash!==approvedPrefix(rows.filter(row=>row.user<=approved.through)).hash
  check(!changed || preview,'已确认的交接原文发生变化，不能直接回查或生成摘要，请重新核对交接')
  let background=''
  if (access.background) {
    const {call,hash,batch}=access.background
    const row=store.entry(call)
    check(row.thread===t.id && row.actor==='manager' && row.batch===batch && row.meta.done,
      '先前确认的背景不属于本对话')
    background=deliveryText(row)
    check(background && sha(background)===hash,'先前确认的背景已变化')
  }
  return {key:access.key,background,rows,access,retained:number,changed}
}

export function topMessage(store,thread) {
  return store.one("SELECT coalesce(max(seq),0) AS n FROM journal WHERE thread=? AND kind NOT IN ('selected','delta')",thread).n
}
export function sessionOwned(store,t,client,record) {
  if (record?.ephemeral && !store.subscriptions?.canContinue?.(client,record))return false
  if (!record?.id || record.invalid || !Number.isSafeInteger(record.cursor) || !ownsBinding(store,t,'manager',client,record)) return false
  const row=store.one("SELECT actor,thread,batch,kind,meta FROM original WHERE id=?",record.cursor)
  if (!row || row.thread!==t.id || row.actor!=='manager' || row.kind!=='turn') return false
  const m=JSON.parse(row.meta)
  if (!m.done || m.state!=='done' || m.session!==record.id || m.client!==client || m.superseded) return false
  const b=store.batch(row.batch)
  // A complete but retired profile still has valid directory markers.
  // Select by the accepted manager segment, never by "last opened".
  const latest=store.one(`SELECT id,json_extract(doc,'$.session') AS session FROM batches
    WHERE thread=? AND json_extract(doc,'$.client')=? AND json_extract(doc,'$.session') IS NOT NULL
    ORDER BY json_extract(doc,'$.user') DESC,rowid DESC LIMIT 1`,t.id,client)
  if (latest && (latest.session!==record.id || latest.id!==b.id)) return false
  return b.manager===t.manager && b.epoch===t.epoch && b.folder===t.folder &&
    !store.one(`SELECT 1 FROM sessions WHERE client=? AND json_extract(doc,'$.id')=?
      AND (thread<>? OR actor<>'manager')`,client,record.id,t.id)
}

// One compact chain per conversation, rooted at a fresh approved segment.
// The native cursor is only a pointer. Reconstruct the proof from the
// actual first dispatched material and the accepted exchange on a return.
function proofHash(t,row,proof,b,first) {
  return digest(['context-v2',identityOf(t),row.hash,proof.line,proof.parent,proof.memory,proof.memoryHash,
    proof.grants,b.route,first.id,first.meta.client,first.meta.session,sha(first.input)])
}
export function sealExchange(store,t,b) {
  if (t.path) b.historySeal=projectWork(store,t,b).hash
  const row=exchange(store,t,b,0)
  check(row,'没有可确认的项目答复')
  const role=b.reportClient && b.reportClient!==b.client?b.id+'/report':'manager'
  const session=store.session(t.id,role,row.client)
  check(ownsBinding(store,t,role,row.client,session) && session?.id===row.session && session.cursor===row.cursor,'收尾答复与原生会话回执不匹配')
  const access=accessOf(t)
  const first=part(store,b,b.route?.call??b.managerCall,'turn')
  if (b.route?.hash) check(sha(deliveryText(first))===b.route.hash,'实际交接材料与确认的版本不符')
  const grants=[...new Set([...(session.grants??[]),
    ...t.memory.flatMap((m,i)=>m.batch===b.id?[m.version??i+1]:[])])]
  const proof={line:access.line,parent:access.anchor??null,memory:t.memory.length,memoryHash:digest(t.memory),grants}
  proof.anchor=proofHash(t,row,proof,b,first)
  b.contextProof=proof
  t.access={...access,thread:t.id,identity:identityOf(t),anchor:proof.anchor}
  store.bind(t.id,role,row.client,{...session,anchor:proof.anchor,line:access.line,
    batch:b.id,grants,seen:t.memory.length})
  store.event(t.id,b.id,'context-sealed',{anchor:proof.anchor,actor:'manager',client:row.client,cursor:row.cursor,work:b.historySeal})
}

export function returnWindow(store,t,scope,client,previous) {
  const unavailable=reason=>({reason})
  if (!previous) return unavailable('首次向这个客户端交接')
  if (!sessionOwned(store,t,client,previous)) return unavailable('原会话失效或归属无法核实')
  const {access,rows}=scope
  const source=store.session(t.id,'manager',t.client)
  if (!sessionOwned(store,t,t.client,source)) return unavailable('当前原生会话无法核实')
  if (previous.line!==access.line || !previous.anchor || !access.anchor || source.line!==access.line ||
      source.anchor!==access.anchor || source.cursor!==rows.at(-1)?.cursor)
    return unavailable('存在重新交接、删减、摘要替代或缺少连续送达凭证')
  const index=rows.findLastIndex(row=>row.client===client)
  if (index<0 || rows[index].id!==previous.batch || rows[index].cursor!==previous.cursor ||
    rows[index].session!==previous.id || rows[index].proof?.anchor!==previous.anchor)
    return unavailable('离开时的会话和已送达位置无法对应')
  // Only the gap is capped. Long conversations with a short verified gap
  // still qualify. Use the original IDs, not content-based deduplication.
  for (const [record,row] of [[previous,rows[index]],[source,rows.at(-1)]]) {
    if (!row?.proof || record.batch!==row.id || record.id!==row.session || record.seen!==row.proof.memory ||
      digest(record.grants)!==digest(row.proof.grants)) return unavailable('原会话的接收范围或记忆版本发生变化')
  }
  if (rows.length-index-1>60) return unavailable('离开已超过 60 轮，需要重新交接')
  let parent=null
  for (const row of rows) {
    const p=row.proof
    if (p?.line!==access.line) {
      if (parent || row.user>rows[index].user) return unavailable('已确认的交接链中断')
      continue
    }
    if (p.memory>t.memory.length || p.memoryHash!==digest(t.memory.slice(0,p.memory)))
      return unavailable('已确认的项目记忆版本或内容发生变化')
    if (p.parent!==parent) return unavailable('缺少一段连续送达凭证')
    const b=store.batch(row.id)
    const first=part(store,b,b.route?.call??b.managerCall,'turn')
    if (!first.meta.done || b.route?.hash && sha(deliveryText(first))!==b.route.hash ||
      proofHash(t,row,p,b,first)!==p.anchor) return unavailable('已确认的问答或递交版本已变化')
    if (b.route?.hash) {
      const confirmation=store.one("SELECT data FROM journal WHERE thread=? AND batch=? AND kind='handoff-confirmed'",t.id,b.id)
      if (!confirmation || JSON.parse(confirmation.data).digest!==b.route.digest ||
        JSON.parse(confirmation.data).hash!==b.route.hash) return unavailable('缺少发送前确认的交接版本')
    }
    const seal=store.one("SELECT data FROM journal WHERE thread=? AND batch=? AND kind='context-sealed' ORDER BY seq DESC LIMIT 1",t.id,b.id)
    if (!seal || JSON.parse(seal.data).anchor!==p.anchor) return unavailable('缺少实际送达的核验记录')
    parent=p.anchor
  }
  if (parent!==access.anchor) return unavailable('交接版本未连续')
  const tail=rows.slice(index+1)
  if (!tail.length) return unavailable('原会话缺少可核对的新增问答')
  const invalid=store.rows(`SELECT doc FROM batches WHERE thread=? AND state<>'done'
    AND json_extract(doc,'$.user')>? ORDER BY rowid`,t.id,rows[index].user).map(r=>JSON.parse(r.doc)).some(b=>
    !b.notDispatched && (b.deliveryIssue || b.route?.accepted ||
      b.route?.call && store.entry(b.route.call).meta.session===previous.id))
  if (invalid) return unavailable('离开期间有未完成或未核实的交接')
  return {tail}
}
