import { check, sha } from '../common.js'
import { uuid } from './ledger.js'
import { memoryVersion } from './project-memory.js'
import { activeSummary, summaryState } from './stage-summary.js'
import { estimateTokens } from './stage-summary-plan.js'
import { approvedPrefix, deliveryText, digest, identityOf, pendingOriginals, returnWindow, sessionOwned, topMessage, transcript } from './transcript.js'

// As in the earlier return-handoff, a native segment can receive a suffix
// only when the entire suffix fits. A transfer can be smaller but MUST show
// the user which rows are missing. These bounds are for history, not input.
const BUDGET=36000, MAX_GAP=60
const lines=parts=>parts.filter(Boolean).join('\n\n')
const ranges=rows=>{
  const result=[]
  for (const row of rows) {
    const last=result.at(-1)
    if (last?.to+1===row.number) last.to=row.number
    else result.push({from:row.number,to:row.number})
  }
  return result
}
const clip=(text,size)=>{
  if (text.length<=size) return text
  const count=Math.floor((size-20)/2)
  return text.slice(0,count).toWellFormed()+'\n…〔中段原文已省略〕…\n'+text.slice(-count).toWellFormed()
}
function renderRow(row,size=Infinity) {
  const body=[row.input,...row.notes,row.answer]
  const title='〔第 '+row.number+' 轮〕'+(row.memorySkipped?'〔平台核对：本轮长期记忆未写入，原文已保留〕':'')
  const labels=body.map((_,i)=>(i===body.length-1?'答复':i?'已送达补充':'用户')+' #'+row.source[i]+'\n')
  const parts=body.slice()
  if (Number.isFinite(size)) {
    // Keep short questions and notes intact. Share the remaining space
    // between the longest fields without losing a whole answer to a fixed
    // per-field allowance or an arbitrary number of supplements.
    let space=size-title.length-labels.reduce((n,s)=>n+1+s.length,0)
    const order=body.map((_,i)=>i).sort((a,b)=>body[a].length-body[b].length)
    for (const [index,i] of order.entries()) {
      const allowance=Math.floor(space/(order.length-index))
      if (body[i].length>allowance && allowance<40) return null
      parts[i]=clip(body[i],allowance)
      space-=parts[i].length
    }
  }
  const history=parts.map((text,i)=>({id:row.source[i],role:i===body.length-1?'manager':'user',text}))
  const text=[title,...parts.map((s,i)=>labels[i]+s)].join('\n')
  return {row,text,history}
}

// Pending provider requests are different from rejected, unsent requests.
// Acknowledging one never retries it or promotes a response to a good turn.
export function pendingDelivery(store,thread,client) {
  const row=store.one(`SELECT doc FROM batches WHERE thread=? AND json_extract(doc,'$.deliveryIssue.status')='unknown'
    AND (? IS NULL OR json_extract(doc,'$.deliveryIssue.client')=?) ORDER BY rowid DESC LIMIT 1`,thread,client??null,client??null)
  if (row) return JSON.parse(row.doc)
}
export function markUnknown(store,b,client,call) {
  const row=store.entry(call)
  check(row.thread===b.thread && row.batch===b.id && row.actor==='manager' && row.meta.client===client,
    '待核实回合不属于当前对话')
  b.deliveryIssue={status:'unknown',client,call,
    hash:digest([b.thread,b.id,call,client,row.meta.session,sha(row.input),sha(row.output)])}
}
export function reviewDelivery(store,t,b,command) {
  const issue=b.deliveryIssue
  check(b.thread===t.id && b.manager===t.manager && b.epoch===t.epoch && b.folder===t.folder &&
    issue?.status==='unknown' && issue.hash===command.hash && command.checked===true,'请先核对该次发送的原文和客户端状态')
  const row=store.entry(issue.call)
  check(row.batch===b.id && row.thread===t.id && row.actor==='manager' &&
    digest([t.id,b.id,row.id,issue.client,row.meta.session,sha(row.input),sha(row.output)])===issue.hash,
    '待核实的原文已变化，请重新查看')
  const old=store.session(t.id,'manager',issue.client)
  if (!old && t.client===issue.client) {
    t.needsRenew=true
    store.saveThread(t)
  }
  if (old?.id===row.meta.session) store.bind(t.id,'manager',issue.client,{...old,invalid:true})
  issue.status='reviewed'
  issue.checkedAt=Date.now()
  store.save(b,'delivery-reviewed',{client:issue.client,call:issue.call})
}

function buildMaterials(scope,summary,range,back) {
  const minimal=range==='recent'||range==='none'
  const source=back??scope.rows
  // Summary coverage controls the initial packet only. Explicitly excluded
  // material is already outside scope and cannot re-enter via a later quote.
  let latest=!back&&!minimal?summary.latest:null
  const background=back||minimal||latest?'':scope.background
  let head=latest?'阶段摘要 V'+latest.version+' · 至第 '+latest.through+' 轮\n'+latest.text:
    background?'先前确认的交接背景\n'+background:''
  // Old summaries and single-turn summaries may cover the entire history.
  // Include the last authorized pair exactly once, even in that case.
  const last=source.at(-1)
  const latestSize=last && latest ? renderRow(last).text.length : 0
  const omittedSummary=!!latest && latestSize<=BUDGET && latestSize+head.length+2>BUDGET
  if (omittedSummary) {
    // Prefer a complete exchange over an abbreviated or misleading summary.
    // Don't re-expand older summarized messages if the summary didn't fit.
    latest=null
    head=''
  }
  const start=Math.min(latest?.covered??0,Math.max(0,source.length-1))
  const available=source.slice(start)
  const selected=[]
  let remaining=BUDGET-(head?head.length+2:0),excerpt=null,unavailable=false
  const max=range==='none'?0:range==='recent'?3:MAX_GAP
  for (let i=available.length-1;i>=0 && selected.length<max;i--) {
    if (omittedSummary && selected.length) break
    const row=renderRow(available[i])
    if (row.text.length>remaining) {
      if (!selected.length) {
        const part=renderRow(available[i],remaining)
        if (part && part.text.length<=remaining) {
          excerpt=part
          remaining-=part.text.length+2
        } else unavailable=true
      }
      break
    }
    selected.unshift(row)
    remaining-=row.text.length+2
  }
  if (!unavailable && !omittedSummary && !minimal && !back && !latest && available.length>selected.length && selected.length<max &&
      available[0]!==excerpt?.row) {
    const first=renderRow(available[0])
    if (first.text.length<=remaining) selected.unshift(first)
  }
  const included=new Set(selected.map(e=>e.row))
  const missing=available.filter(row=>!included.has(row))
  const entries=excerpt?[...selected,excerpt]:selected
  const text=lines([head,...entries.map(e=>e.text)])
  const history=entries.flatMap(e=>e.history)
  return {text,history,selected:selected.map(r=>r.row),missing,excerpt:excerpt?.row.number,latest,omittedSummary,
    unavailable,incomplete:missing.length>0 || text.length>BUDGET}
}

function derive(store,t,{client,text,range='auto',model,effort,attachmentProof}) {
  check(['auto','renew','recent','none'].includes(range),'交接范围无效')
  check(!store.active(t.id) && !activeSummary(store,t.id),'对话中还有正在进行的任务')
  const issue=pendingDelivery(store,t.id,client)
  check(!issue,'有一条发送结果不明，请先核对该客户端的发送记录，不会自动重发')
  const repeated=store.one(`SELECT 1 FROM batches b JOIN original u ON u.id=json_extract(b.doc,'$.user') WHERE b.thread=? AND json_extract(b.doc,'$.deliveryIssue.status')='unknown' AND u.input=? LIMIT 1`,t.id,text)
  check(!repeated,'上次相同消息的送达结果不明，请先核对')
  const previous=store.session(t.id,'manager',client)
  const identity=identityOf(t)
  check(!t.access?.identity || t.access.identity===identity,'对话授权域已改变，请核对管家和项目')
  const same=t.client===client
  const known=previous && sessionOwned(store,t,client,previous)
  const started=previous || memoryVersion(t) || store.one('SELECT 1 FROM batches WHERE thread=? LIMIT 1',t.id)
  const reviewed=store.one(`SELECT 1 FROM batches WHERE thread=? AND json_extract(doc,'$.deliveryIssue.client')=?
    AND json_extract(doc,'$.deliveryIssue.status')='reviewed' AND json_extract(doc,'$.user')>? LIMIT 1`,t.id,client,previous?.cursor??0)
  if (!t.forceHandoff && !reviewed && range==='auto' && (!started || (same && (known || !previous && !t.access &&
    !store.one("SELECT 1 FROM batches WHERE thread=? AND state='done' LIMIT 1",t.id)))))
    return {view:{required:false,client,source:t.client},previous}
  const scope=transcript(store,t,{preview:true})
  const summary=summaryState(store,t,scope)
  const checkpoint=scope.access.checkpoint
  check(!checkpoint || (summary.latest?.covered>=checkpoint.covered && summary.latest.through>=checkpoint.through),
    '已确认摘要的来源或版本无法核实，未展开旧原文')
  const back=scope.changed?{reason:'此前确认的交接原文已变化，请重新核对。'}:t.forceHandoff?{reason:'上次由其他客户端协助收尾，原会话缺少完整回执。'}:reviewed?{reason:'上一次发送结果曾不明，需要重新交接。'}:
    !same && range==='auto'?returnWindow(store,t,scope,client,previous):null
  let mode=back?.tail?'return':(scope.changed||t.forceHandoff||reviewed||previous||same||range!=='auto')?'renew':'transfer'
  let reason=back?.reason??(back?.tail?'已核对原会话和全部连续回合，只补离开后的内容。':
    range==='auto'?'原会话失效或编号无法核实，需建立新段。':'按所选范围重新交接，新建原生会话。')
  if(previous?.ephemeral && !known && mode==='renew' && !reviewed && !t.forceHandoff && !scope.changed)
    reason='上次 Codex 临时线程已结束。以下交接材料来自 Next 保存的本机记录。'
  let material=buildMaterials(scope,summary,range,back?.tail)
  if (mode==='return' && material.incomplete) {
    mode='renew'
    reason='离开后的完整原文超出补发预算，需要重新交接。'
    material=buildMaterials(scope,summary,range,null)
  }
  const {omittedSummary,missing,selected,excerpt,latest}=material
  const overBudget=material.unavailable || material.text.length>BUDGET
  const source=store.session(t.id,'manager',t.client)
  const view={required:true,mode,client,source:t.client,range,reason,total:scope.rows.length,
    excluded:scope.retained-scope.rows.length,rounds:ranges(selected),missing:ranges(missing),excerpt,refs:selected.map(r=>({number:r.number,ids:r.source})),
    covered:latest?.covered??0,through:latest?.through,version:latest?.version,
    omittedSummary,
    text:material.text,overBudget,estimatedInput:estimateTokens(material.text),limit:BUDGET,
    summary:{plan:scope.changed?{...summary.plan,parts:0}:summary.plan,usage:summary.usage,last:summary.jobs[0]}}
  const pending=['none','recent'].includes(range)?[]:pendingOriginals(store,t).map(r=>[r.id,r.hash])
  if (t.path) view.lookup={
    pending:pending.length,
    rounds:ranges(['none','recent'].includes(range)?selected:scope.rows),
    work:!['none','recent'].includes(range),
    memory:!['none','recent'].includes(range)
  }
  view.digest=digest(['handoff-v4',identity,t.path,t.permission,t.collaborators,model,effort,sha(text),pending,
    topMessage(store,t.id),scope.access,scope.rows.map(row=>row.hash),latest?.id,source,previous,t.memory,view])
  if(attachmentProof)view.digest=digest([view.digest,attachmentProof])
  return {view,material,scope,pending}
}

export const previewHandoff=(store,t,request)=>derive(store,t,request).view

// Recompute inside Ledger.command. The browser can supply edited text and
// a quote, but never session IDs, arrays of memory grants or record numbers.
export function prepareSend(store,t,command) {
  const approval=command.handoff
  const {view,material,scope,pending}=derive(store,t,{...command,range:approval?.range??'auto'})
  if (!view.required) {
    check(!approval,'交接预览已过期，请重新核对当前会话')
    return {route:{mode:'native',client:command.client}}
  }
  check(approval && approval.digest===view.digest,'请先预览交接，材料或会话已变化时需要重新确认')
  const edited=approval.edited!==undefined && approval.edited!==view.text
  check(!edited || view.mode!=='return','编辑材料会中断原会话连续性，请先选择重新交接')
  check(edited || !view.overBudget,'先前确认的材料过长，需调整范围或生成阶段摘要')
  const text=edited?approval.edited:view.text
  check(typeof text==='string' && text.isWellFormed() && !text.includes('\0') && text.length<=BUDGET,
    '交接材料无效或超出 36000 字符预算')
  const returning=view.mode==='return'
  // Keep explicit restrictions durable. Missing text due only to a token
  // budget or a stage summary is not a user-requested exclusion.
  const partial=edited||['none','recent'].includes(view.range)||(!t.path&&material.incomplete)
  const limited=partial||material.incomplete||!!material.latest||view.mode==='renew'
  const route={mode:view.mode,client:command.client,from:t.client,range:view.range,reason:view.reason,
    edited,renew:!returning,changed:limited,digest:view.digest,hash:sha(text),omittedSummary:!edited&&view.omittedSummary,
    total:view.total,excluded:view.excluded,rounds:edited?[]:view.rounds,missing:edited?ranges(scope.rows):view.missing,
    excerpt:edited?undefined:view.excerpt,covered:edited?0:view.covered,through:edited?undefined:view.through,
    version:edited?undefined:view.version,summary:edited?undefined:material.latest?.id}
  if (view.lookup) route.lookup=edited?{rounds:[],work:false,memory:false}:view.lookup
  const restricted=partial && (edited || !!view.excerpt || !!material.latest || !!scope.background)
  const fresh=uuid()
  const access={...(partial?{key:fresh,since:-1,cut:memoryVersion(t),grants:[]}:scope.access),
    thread:t.id,identity:identityOf(t),recipient:command.client,approval:view.digest}
  if (!partial) {
    access.approved=approvedPrefix(scope.rows)
    access.pending=pending
  }
  if (limited) Object.assign(access,{line:fresh,anchor:null})
  if (partial && !restricted) access.carry=material.selected.map(({id,hash})=>({id,hash}))
  if (partial) access.limitedWork=material.selected.map(row=>row.id)
  if (restricted && text) access.background={hash:sha(text)}
  if (material.latest && !partial) access.checkpoint={id:material.latest.id,through:view.through,covered:view.covered}
  const packet=text?{type:returning?'补充缺口':'项目交接',text,
    history:edited?[]:material.history}:undefined
  return {route,access,packet}
}

export function handoffReceipt(store,t,b) {
  const r=b.route
  check(b.thread===t.id && r && r.mode!=='native','没有该批交接记录')
  const first=r.call?store.entry(r.call):null
  if (first) check(first.actor==='manager' && first.thread===t.id && first.batch===b.id &&
    first.meta.client===r.client && sha(deliveryText(first))===r.hash,'实际材料与确认记录不符')
  return {...r,text:first?deliveryText(first):null,status:b.deliveryIssue?.status??
    (b.notDispatched||!first?'unsent':r.accepted?'accepted':first.meta.done?'replied':'pending')}
}
