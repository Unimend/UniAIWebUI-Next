// Platform stage summaries are supplemental context. They never change the
// native conversation, the original turns, project memory or publication state.
import {check,sha} from '../common.js'
import {clientError} from '../providers/peer.js'
import {authority,compileSummary,summaryPrompt,summarySource} from './stage-summary-plan.js'

const active = "state IN ('queued','running')"
const stale = '对话或授权范围已变化，阶段摘要未采用，请重新查看。'
const interrupted = '内核重启，摘要已中断，未采用未完成的结果，也不会自动重发。'
const stopped = '已停止摘要，保留原文和上次已完成的版本。'
const atomic = (store,fn) => store.db.isTransaction ? fn() : store.lock(fn)
const initialized = store => !!store.one("SELECT 1 FROM sqlite_master WHERE type='table' AND name='stage_summary_jobs'")

export function initSummaries(store) {
  // Each committed version points to the final reply in the associated job.
  // The original turns remain in the desk ledger.
  store.db.exec(`
    CREATE TABLE IF NOT EXISTS stage_summary_jobs(
      id TEXT PRIMARY KEY, thread TEXT NOT NULL REFERENCES threads(id), scope TEXT NOT NULL,
      client TEXT NOT NULL, state TEXT NOT NULL, created INTEGER NOT NULL,
      updated INTEGER NOT NULL, error TEXT, meta TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS stage_one_active ON stage_summary_jobs(thread) WHERE ${active};
    CREATE INDEX IF NOT EXISTS stage_history ON stage_summary_jobs(thread,scope,created);
    CREATE TABLE IF NOT EXISTS stage_summary_steps(
      job TEXT NOT NULL REFERENCES stage_summary_jobs(id), part INTEGER NOT NULL, state TEXT NOT NULL,
      started INTEGER NOT NULL, ended INTEGER, prompt TEXT NOT NULL, reply TEXT, model TEXT, error TEXT,
      tokens INTEGER, cached INTEGER, input INTEGER, output INTEGER, ms INTEGER, PRIMARY KEY(job,part)
    );
    CREATE TABLE IF NOT EXISTS stage_summary_versions(
      id TEXT PRIMARY KEY REFERENCES stage_summary_jobs(id), thread TEXT NOT NULL REFERENCES threads(id),
      scope TEXT NOT NULL, version INTEGER NOT NULL, parent TEXT REFERENCES stage_summary_versions(id),
      created INTEGER NOT NULL, covered INTEGER NOT NULL, through INTEGER NOT NULL, prefix TEXT NOT NULL,
      text_hash TEXT NOT NULL, UNIQUE(thread,scope,version)
    );
  `)
}

function latestVersion(store,thread,source) {
  const rows=store.rows(`SELECT v.*,j.client,j.meta,s.reply,s.model,
      (SELECT count(*) FROM stage_summary_steps WHERE job=v.id AND state='done') AS completed
    FROM stage_summary_versions v
    JOIN stage_summary_jobs j ON j.id=v.id AND j.thread=v.thread AND j.scope=v.scope
    JOIN stage_summary_steps s ON s.job=j.id AND s.part=json_extract(j.meta,'$.plan.parts')
    WHERE v.thread=? AND v.scope=? AND j.state='done' AND s.state='done' ORDER BY v.version`,thread.id,source.key)
  let latest=null
  const approved=new Map()
  const checkpoint=source.checkpoint
  const inherited=new Set()
  for (const row of rows) {
    const {plan,parent:expectedParent}=JSON.parse(row.meta)
    const covered=approved.get(row.parent)?.covered??0
    if (row.parent!==expectedParent || (row.parent && !approved.has(row.parent)) ||
        row.completed!==plan.parts || plan.covered!==covered || row.through!==plan.to ||
        row.covered!==covered+plan.pending || row.through!==source.rows[row.covered-1]?.number ||
        row.prefix!==source.prefix[row.covered]) continue
    const text=JSON.parse(row.reply)?.trim()
    if (!text || sha(text)!==row.text_hash) continue
    const {id,version,parent,through,client,model,created}=row
    const candidate={id,version,parent,text,covered:row.covered,through,client,model,created,kind:'stage-summary',native:false}
    approved.set(id,candidate)
    // After a summary-only transfer, a sibling checkpoint of the same size is
    // not equivalent. Only this version and its descendants may be continued.
    if (checkpoint && !inherited.has(parent) &&
        (id!==checkpoint.id || row.covered!==checkpoint.covered || through!==checkpoint.through)) continue
    inherited.add(id)
    latest=candidate
  }
  return latest
}

function rawJob(store,thread,id) {
  const row=store.one('SELECT * FROM stage_summary_jobs WHERE thread=? AND id=?',thread,id)
  check(row,'阶段摘要任务不属于当前对话')
  return {...row,meta:JSON.parse(row.meta)}
}

const fields=['tokens','cached','input','output','ms']
function usage(store,thread,job) {
  const sums=fields.map(f=>'count('+f+') AS '+f+'_count,coalesce(sum('+f+'),0) AS '+f)
  const row=store.one('SELECT count(*) AS calls,'+sums.join(',')+
    ' FROM stage_summary_steps WHERE '+(job?'job=?':'job IN (SELECT id FROM stage_summary_jobs WHERE thread=?)'),job??thread)
  const out={calls:row.calls,knownTokens:row.tokens,unknownUsage:row.calls-row.tokens_count}
  for (const f of fields) out[f]=row[f+'_count']===row.calls?row[f]:null
  return out
}

function jobView(store,job,detail=false) {
  const {id,thread,client,state,error,created,updated}=job
  const steps=store.rows('SELECT part AS "index",state,started,ended,model,error,tokens,cached,input,output,ms'+
    (detail?',prompt,reply':'')+' FROM stage_summary_steps WHERE job=? ORDER BY part',id)
  if (detail) for (const step of steps) {
    step.text=step.reply===null?null:JSON.parse(step.reply)
    delete step.reply
  }
  return {id,thread,client,state,created,updated,error,...job.meta.plan,
    completed:steps.filter(s=>s.state==='done').length,usage:usage(store,thread,id),steps}
}

export function summaryJob(store,thread,id) {
  return jobView(store,rawJob(store,thread.id,id),true)
}

export function activeSummary(store,threadId) {
  if (!initialized(store)) return null
  const row=store.one('SELECT id FROM stage_summary_jobs WHERE thread=? AND '+active,threadId)
  return row ? jobView(store,rawJob(store,threadId,row.id)) : null
}

function prepare(store,thread,scope) {
  const source=summarySource(thread,scope)
  const ready=initialized(store)
  const latest=ready?latestVersion(store,thread,source):null
  if (source.checkpoint && !latest) {
    const blocked='已确认摘要的来源或版本无法核实，未展开旧原文'
    return {source,latest:null,plan:{total:source.rows.length,covered:0,recent:0,pending:0,from:null,to:null,
      parts:0,estimatedInput:0,digest:null,blocked}}
  }
  const generation=ready?store.one('SELECT id,state FROM stage_summary_jobs WHERE thread=? ORDER BY rowid DESC LIMIT 1',thread.id):null
  return {source,latest,...compileSummary(thread,source,latest,generation??null)}
}

export function summaryState(store,thread,scope) {
  const {source,latest,plan}=prepare(store,thread,scope)
  if (!initialized(store)) return {latest,plan,jobs:[],usage:{calls:0,tokens:0,knownTokens:0,unknownUsage:0,cached:0,input:0,output:0,ms:0}}
  const jobs=store.rows('SELECT id FROM stage_summary_jobs WHERE thread=? AND scope=? ORDER BY rowid DESC LIMIT 12',
    thread.id,source.key).map(({id})=>jobView(store,rawJob(store,thread.id,id)))
  // Preserve the cost of older jobs even when a narrower handoff deliberately
  // excludes their text and prevents their reuse as summary material.
  return {latest,plan,usage:usage(store,thread.id),jobs}
}

function event(store,job,kind,index) {
  store.event(job.thread,null,'summary-'+kind,{id:job.id,parts:job.meta.plan.parts,...(index?{index}:{})})
}

// The job stores only a quote, continuity fingerprints and references. The
// actual per-part prompts are recorded atomically just before dispatch.
export function startSummary(store,thread,scope,{digest,client,id}) {
  return atomic(store,()=>{
    check(typeof id==='string' && /^[a-zA-Z0-9_-]{1,96}$/.test(id) &&
      typeof client==='string' && client.trim(),'阶段摘要任务参数无效')
    check(!thread.archived && !store.active(thread.id) && !activeSummary(store,thread.id),'当前有任务进行中或对话不可用')
    check(authority(store.thread(thread.id))===authority(thread),stale)
    const {source,latest,plan,basis}=prepare(store,thread,scope)
    check(!plan.blocked,plan.blocked)
    check(plan.digest===digest,'摘要范围或上次任务已变化，请重新查看。')
    check(plan.pending && plan.parts,'没有可增量整理的已确认问答')
    const now=Date.now()
    const meta={plan,basis,parent:latest?.id??null,authority:authority(thread),head:source.prefix.at(-1)}
    store.exec("INSERT INTO stage_summary_jobs VALUES(?,?,?,?,'queued',?,?,NULL,?)",
      id,thread.id,source.key,client,now,now,JSON.stringify(meta))
    const job=rawJob(store,thread.id,id)
    event(store,job,'queued')
    return jobView(store,job)
  })
}

function transition(store,job,state,error=null) {
  const changed=store.exec('UPDATE stage_summary_jobs SET state=?,updated=?,error=? WHERE id=? AND state=?',
    state,Date.now(),error,job.id,job.state).changes
  check(changed===1,'阶段摘要任务状态已改变')
  event(store,job,state)
}

export function recoverSummaries(store) {
  return atomic(store,()=>{
    const rows=store.rows('SELECT thread,id FROM stage_summary_jobs WHERE '+active)
    for (const row of rows) {
      const job=rawJob(store,row.thread,row.id)
      store.exec("UPDATE stage_summary_steps SET state='interrupted',ended=?,error=? WHERE job=? AND state='running'",
        Date.now(),interrupted,job.id)
      transition(store,job,'interrupted',interrupted)
    }
    return rows.length
  })
}

function ensureCurrent(store,job,current) {
  const {thread,scope}=current()
  check(thread.id===job.thread && authority(thread)===job.meta.authority &&
    authority(store.thread(job.thread))===job.meta.authority && !store.active(job.thread),stale)
  const source=summarySource(thread,scope)
  check(source.key===job.scope && source.prefix.at(-1)===job.meta.head,stale)
  const latest=latestVersion(store,thread,source)
  check((!source.checkpoint || latest) && (latest?.id??null)===job.meta.parent,stale)
  return {thread,source,latest}
}

function validateReply(result) {
  const text=result?.text
  check(typeof text==='string' && text.trim() && text.isWellFormed() && !text.includes('\0') &&
    text.trim().length<=1800,'阶段摘要为空、超长或格式无效，未采用本次结果。')
  const statuses=[result.state,result.status,result.phase,result.finishReason,result.finish_reason,result.stopReason]
  const incomplete=['length','max_tokens','max_output_tokens','error','failed','cancelled','canceled','interrupted',
    'incomplete','unknown','commentary','partial_answer','running','in_progress','content_filter','refusal','tool_calls','tool_use']
  check(result.done!==false && !result.truncated && !result.error &&
    !statuses.some(value=>incomplete.includes(String(value).toLowerCase())),
    '客户端未返回完整的阶段摘要。')
  let action
  try { action=JSON.parse(text.trim().replace(/^\x60{3}(?:json)?\s*/i,'').replace(/\s*\x60{3}$/,'')) } catch {}
  check(!result.toolRequested && !result.toolCalls?.length && !result.tool_calls?.length && !action?.action && !action?.tool &&
    !action?.tool_calls && !action?.files,'阶段摘要不允许使用工具或派发任务。')
  return text.trim()
}

const count=n=>Number.isSafeInteger(n) && n>=0?n:null
function recordStep(store,job,index,start,result,state,error) {
  const stat=field=>count(result?.usage?.[field])??count(result?.[field])
  const current=rawJob(store,job.thread,job.id)
  // A late reply after recovery can explain usage but cannot reactivate a job.
  const late=current.state==='interrupted'
  if (!late && current.state!=='running') return false
  const raw=typeof result?.text==='string'?JSON.stringify(result.text):null
  const ended=Date.now()
  const recorded=store.exec('UPDATE stage_summary_steps SET state=?,ended=?,reply=?,model=?,error=?,'+
    'tokens=?,cached=?,input=?,output=?,ms=? WHERE job=? AND part=? AND state=? AND reply IS NULL',
    late?'interrupted':state,ended,raw,typeof result?.model==='string'?result.model:null,late?interrupted:error,
    stat('tokens'),stat('cached'),stat('input'),stat('output'),stat('ms')??Math.max(0,ended-start),
    job.id,index,late?'interrupted':'running').changes
  if (late) {
    if (recorded) event(store,job,'late-usage',index)
    return false
  }
  check(recorded===1,'阶段摘要回执已处理')
  if (state==='done') {
    store.exec('UPDATE stage_summary_jobs SET updated=? WHERE id=?',ended,job.id)
    event(store,job,'progress',index)
  } else transition(store,current,state,error)
  return state==='done'
}

function commit(store,job,current,signal,text) {
  const live=rawJob(store,job.thread,job.id)
  if (live.state!=='running') return
  const {source}=ensureCurrent(store,live,current)
  signal?.throwIfAborted()
  const {plan,parent}=live.meta
  const covered=plan.covered+plan.pending
  const parts=store.one("SELECT count(*) n FROM stage_summary_steps WHERE job=? AND state='done'",job.id)
  check(parts.n===plan.parts && source.rows[covered-1].number===plan.to,'阶段摘要尚未完整，未更新覆盖范围。')
  const version=store.one('SELECT coalesce(max(version),0)+1 n FROM stage_summary_versions WHERE thread=? AND scope=?',
    job.thread,job.scope).n
  store.exec(`INSERT INTO stage_summary_versions(id,thread,scope,version,parent,created,covered,through,prefix,text_hash)
    VALUES(?,?,?,?,?,?,?,?,?,?)`,
    job.id,job.thread,job.scope,version,parent,Date.now(),covered,plan.to,source.prefix[covered],sha(text))
  transition(store,live,'done')
}

export async function runSummary(store,thread,scope,ref,{ask,signal,current=()=>({thread:store.thread(thread.id),scope})}) {
  check(!store.db.isTransaction,'请先提交阶段摘要请求')
  const view=()=>jobView(store,rawJob(store,thread.id,ref.id))
  const claim=store.lock(()=>{
    const job=rawJob(store,thread.id,ref.id)
    if (job.state!=='queued') return null
    check(job.client===ref.client && job.meta.plan.digest===ref.digest,'阶段摘要任务引用不符')
    transition(store,job,'running')
    return job
  })
  if (!claim) return view()
  try {
    signal?.throwIfAborted()
    const now=ensureCurrent(store,claim,current)
    const {basis,chunks}=compileSummary(now.thread,now.source,now.latest,null)
    check(basis===claim.meta.basis,stale)
    let text=now.latest?.text??''
    for (const [i,chunk] of chunks.entries()) {
      const index=i+1, prompt=summaryPrompt(text,chunk,index,chunks.length)
      const started=store.lock(()=>{
        const live=rawJob(store,claim.thread,claim.id)
        if (live.state!=='running') return null
        if (i) ensureCurrent(store,live,current)
        signal?.throwIfAborted()
        const time=Date.now()
        store.exec("INSERT INTO stage_summary_steps(job,part,state,started,prompt) VALUES(?,?,'running',?,?)",
          live.id,index,time,prompt)
        event(store,live,'dispatch',index)
        return time
      })
      if (started===null) return view()
      let result,error
      try {
        result=await ask(prompt,index)
        text=validateReply(result)
      } catch (e) {
        result??=e
        error=clientError(e?.message || '阶段摘要请求失败，未采用本次结果。')
      }
      const state=signal?.aborted?'stopped':error?'failed':'done'
      const ok=store.lock(()=>recordStep(store,claim,index,started,result,state,state==='stopped'?stopped:error??null))
      if (!ok) return view()
    }
    store.lock(()=>commit(store,claim,current,signal,text))
  } catch (error) {
    store.lock(()=>{
      const live=rawJob(store,claim.thread,claim.id)
      if (live.state==='running') transition(store,live,signal?.aborted?'stopped':'failed',
        signal?.aborted?stopped:clientError(error?.message || stale))
    })
  }
  return view()
}
