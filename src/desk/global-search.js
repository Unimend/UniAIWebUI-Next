import {setImmediate as yieldToRuntime} from 'node:timers/promises'
import {check,sha} from '../common.js'
import {structured} from './plan.js'
import {assistantWork} from './project-history.js'

// Human-facing only. Do not use this cross-project view for model recall.
// Never copy native prompts, unreviewed candidates or hidden metadata into
// a search index. The public projection is rebuilt on the original records.
const error='请检查搜索条件'
const stale='这条记录已变化，请重新搜索。'
const clauses = {
  all:"o.kind IN ('user','note','turn')",
  user:"o.kind IN ('user','note')",
  note:"o.kind='note'",
  manager:"o.kind='turn' AND o.actor='manager' AND t.folder IS NOT NULL",
  assistant:"o.kind='turn' AND (o.actor<>'manager' OR t.folder IS NULL)"
}
function boundary(value,end=false) {
  check(typeof value==='string' && /^\d{4}-\d{2}-\d{2}$/.test(value),error)
  const [year,month,day]=value.split('-').map(Number)
  const date=new Date(year,month-1,day)
  check(date.getFullYear()===year && date.getMonth()===month-1 && date.getDate()===day,'日期无效')
  if(end)date.setDate(day+1)
  return date.valueOf()
}
const fields=(req,allowed)=>check(Object.keys(req).every(key=>allowed.includes(key)),error)
const validId=id=>typeof id==='string' && id.length>0 && id.length<=180
const position=id=>Number.isSafeInteger(id) && id>0
const separators=/[\s·._–—-]/u

// Match partial words in any order. Ignore case, width and common separators
// unless punctuation was requested literally. Calculate offsets against the
// original string so highlighting never rewrites or splits a character.
function matcher(query) {
  check(typeof query==='string' && query.length<=256 && query.isWellFormed() && !query.includes('\0'),error)
  const words=[...new Set(query.normalize('NFKD').toLowerCase().trim().split(/\s+/u).filter(Boolean))]
  check(words.length<=12,'请使用不超过 12 个关键词')
  const loose=!words.some(w=>separators.test(w))
  function fold(value) {
    const s=value.normalize('NFKD').toLowerCase()
    return loose?s.replace(/[\s·._–—-]+/gu,''):s
  }
  return text=>{
    if(!words.length)return []
    const hay=fold(text)
    const spans=[]
    for(const term of words) {
      const index=hay.indexOf(term)
      if(index<0)return
      spans.push([index,index+term.length])
    }
    spans.sort((x,y)=>x[0]-y[0])
    if(hay===text)return spans
    const ends=spans.map(pair=>[pair[1],pair]).sort((a,b)=>a[0]-b[0])
    let n=0,p=0,start=0,finish=0
    for(const ch of text) {
      const next=n+fold(ch).length
      while(start<spans.length && spans[start][0]<next)spans[start++][0]=p
      p+=ch.length
      while(finish<ends.length && ends[finish][0]<=next)ends[finish++][1][1]=p
      if(finish===ends.length)break
      n=next
    }
    return spans
  }
}

function snippet(text,spans) {
  const at=spans[0]?.[0]??0
  const start=Math.max(0,at-44)
  const end=Math.min(text.length,Math.max(start+176,(spans[0]?.[1]??0)+48))
  // Bound the response even if the match includes a very long blank run.
  const last=Math.min(end,start+420)
  const prefix=start?'…':''
  const left=start-prefix.length
  return {
    snippet:prefix+text.slice(start,last).toWellFormed()+(text.length>last?'…':''),
    spans:spans.filter(([a])=>a<last).map(([a,b])=>[a-left,Math.min(b,last)-left])
  }
}

const sql=String.raw`
  SELECT o.id,o.batch,o.thread,o.kind,o.actor,o.created,t.folder IS NOT NULL AS project,
    json_extract(t.doc,'$.title') AS title,
    CASE WHEN o.kind IN ('user','note') THEN o.input
         WHEN o.actor='manager' THEN o.output ELSE '' END AS body,
    CASE WHEN o.kind IN ('user','note') THEN json_extract(o.meta,'$.attachments') END AS attachments,
    CASE WHEN o.kind='note' THEN json_extract(b.doc,'$.notes') END AS notes
  FROM original o JOIN batches b ON b.id=o.batch AND b.thread=o.thread
  JOIN threads t ON t.id=o.thread
  WHERE (
    (o.kind='user' AND o.actor='manager' AND o.id=json_extract(b.doc,'$.user')) OR
    o.kind='note' OR
    (o.kind='turn' AND json_extract(o.meta,'$.state')='done' AND json_extract(o.meta,'$.done')=1
      AND coalesce(json_extract(o.meta,'$.superseded'),0)=0
      AND (o.actor<>'manager' OR
           (o.id=json_extract(b.doc,'$.answer') AND json_extract(o.meta,'$.visible')=1)))
  )
`
function project() {
  let last,accepted
  return (store,row)=>{
    const {id,thread,batch,actor,created,kind,title}=row
    const item={id,thread,batch,created,kind,title,project:Boolean(row.project)}
    let text=row.body
    if(kind!=='turn') {
      item.role='user'
      if(kind==='note') {
        const note=JSON.parse(row.notes||'[]').find(n=>n.id===id && n.actor===actor)
        if(!note)return
        item.status=note.status
        if(actor!=='manager') {
          const b=store.batch(batch)
          const job=[...b.tasks,...(b.retiredTasks??[]),b.reviewer].find(j=>j?.id===actor)
          if(job)item.recipient=job.role
        }
      }
      const attachments=row.attachments && JSON.parse(row.attachments)
      if(Array.isArray(attachments))for(const f of attachments) {
        if(typeof f?.name==='string')text+='\n附件 · '+f.name.slice(0,255)
      }
    } else if(actor==='manager') {
      item.role=item.project?'manager':'assistant'
      if(item.project) {
        const result=structured(text)
        if(result && typeof result==='object') {
          if((result.action && result.action!=='answer') || typeof result.answer!=='string')return
          text=result.answer
        } else if(/^\s*(?:\{|[\x60]{3}json)/i.test(text))return
      }
    } else {
      if(last!==batch) {
        last=batch
        accepted=[]
        // The same evidence checks used by project recall and Finder apply.
        // A missing/changed receipt must never expose the raw tool envelope.
        try {accepted=assistantWork(store,{id:thread},store.batch(batch),{partial:true})}
        catch {return}
      }
      const receipt=accepted.find(a=>a.id===id && a.actor===actor)
      if(!receipt)return
      item.role='assistant'
      item.job=receipt.role
      item.previous=!receipt.current
      text=receipt.text
    }
    if(typeof text!=='string' || !text.trim())return
    return {item,text}
  }
}
const fingerprint=(item,text)=>sha(JSON.stringify([item.id,item.thread,item.batch,item.role,text]))

export async function globalSearch(store,req) {
  const match=matcher(req.query===undefined?'':req.query)
  if(req.op==='global-record') {
    fields(req,['op','query','thread','batch','id','proof'])
    check(position(req.id) && validId(req.thread) && validId(req.batch) && typeof req.proof==='string',error)
    const row=store.one(sql+' AND o.id=? AND o.thread=? AND o.batch=?',req.id,req.thread,req.batch)
    const result=row && project()(store,row)
    check(result && fingerprint(result.item,result.text)===req.proof,stale)
    const spans=match(result.text)
    check(spans,stale)
    return {...result.item,text:result.text,spans}
  }
  fields(req,['op','query','role','scope','thread','since','until','before','limit'])
  const {role='all',scope='all',thread='',before=Number.MAX_SAFE_INTEGER,limit=20,since='',until=''}=req
  check(req.op==='global-search' && typeof role==='string' && Object.hasOwn(clauses,role) &&
    ['all','project','chat'].includes(scope) && (thread===''||validId(thread)) &&
    position(before) && position(limit) && limit<=40,error)
  const from=since===''?0:boundary(since), to=until===''?Number.MAX_SAFE_INTEGER:boundary(until,true)
  check(from<to,'开始日期不能晚于结束日期')
  const condition=[clauses[role],'o.created>=?','o.created<?']
  const args=[from,to]
  if(thread) {condition.push('o.thread=?');args.push(thread)}
  if(scope!=='all')condition.push(scope==='project'?'t.folder IS NOT NULL':'t.folder IS NULL')
  const stmt=store.db.prepare(sql+' AND '+condition.join(' AND ')+' AND o.id<? ORDER BY o.id DESC LIMIT 64')
  const items=[]
  let cursor=before
  while(true) {
    // Never keep an iterator or a SQLite read transaction across an await.
    const visible=project()
    let count=0
    for(const row of stmt.iterate(...args,cursor)) {
      cursor=row.id
      count++
      const entry=visible(store,row)
      if(!entry)continue
      const {item,text}=entry
      const spans=match(text)
      if(!spans)continue
      if(items.length===limit)return {items,next:items.at(-1).id}
      items.push({...item,proof:fingerprint(item,text),...snippet(text,spans)})
    }
    if(count<64)return {items}
    await yieldToRuntime()
  }
}
