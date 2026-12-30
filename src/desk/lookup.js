import {check} from '../common.js'
import {relativeName} from '../executor/files.js'
import {checkedWork} from './project-history.js'
import {selectMemory} from './project-memory.js'
import {accessOf,memoryAllowed,pendingOriginals,transcript} from './transcript.js'

function queryText(value) {
  check(typeof value==='string' && value.trim() && value.length<=256 && !value.includes('\0'),'请输入简短的检索内容')
  return value
}

function page(text,id,role,{offset=0,length=16000}) {
  check(Number.isSafeInteger(id) && id>0 && Number.isSafeInteger(offset) && offset>=0 &&
    Number.isSafeInteger(length) && length>0 && length<=32000,'原文编号或分页范围无效')
  let total=0,part=''
  for (const c of text) {
    if (total>=offset && total<offset+length) part+=c
    total++
  }
  check(offset<total,'原文偏移超出范围')
  return {id,role,text:part,offset,total,...(offset+length<total?{next:offset+length}:{})}
}

function authorize(store,t,b,task,session) {
  check(!task && t.path && t.id===b.thread && t.manager===b.manager && t.folder===b.folder && t.epoch===b.epoch &&
    (!b.reportClient || b.reportClient===b.client),'项目历史和长期记忆仅供当前项目管家按授权查询')
  const active=store.thread(t.id)
  const scope=accessOf(t)
  const crossing=b.route?.mode && b.route.mode!=='native' && !b.route.accepted
  check(active.manager===t.manager && active.epoch===t.epoch && active.folder===t.folder &&
    (!b.allowed || b.allowed.includes(b.client)) && (!scope.recipient || scope.recipient===b.client),
    '管家任期、所属项目或客户端不符')
  if (crossing) {
    const row=store.one("SELECT data FROM journal WHERE thread=? AND batch=? AND kind='handoff-confirmed'",t.id,b.id)
    const grant=row && JSON.parse(row.data)
    check(grant && grant.client===b.client && grant.digest===b.route.digest && scope.approval===grant.digest &&
      grant.hash===b.route.hash,'本次客户端尚未获准回查')
  } else check(active.client===b.client && JSON.stringify(accessOf(active))===JSON.stringify(scope),
    '本次历史授权已变化')
  if (session && b.session) check(session===b.session,'仅限本次管家会话')
  return scope
}

const denied='禁止读取其他项目或不在本次授权范围内的原文'
function records(row) {
  return [row.input,...row.notes,row.answer].map((text,i)=>({
    id:row.source[i],actor:'manager',role:i===row.source.length-1?'manager':'user',
    kind:i===0?'user':i===row.source.length-1?'answer':'note',text
  }))
}
function pageItem(item,row,request) {
  const {text,id,role,...extra}=item
  return {...page(text,id,role,request),...extra,batch:row.id,round:row.number}
}

// A handoff selects the default wire packet. Authorized retrieval uses the
// entire approved project scope, including rows behind a stage summary.
export function recall(store,t,b,task,request,actorSession) {
  const access=authorize(store,t,b,task,actorSession)
  const out={}
  if (request.memory) {
    const query=request.memory===true?store.entry(b.user).input:queryText(request.memory)
    out.memory=selectMemory(t,query,{allow:m=>memoryAllowed(access,m),targeted:request.memory!==true})
  }
  if (!request.search && request.record==null && request.receipt==null &&
      request.round==null && request.source==null) return out
  const rows=[...transcript(store,t).rows,...pendingOriginals(store,t)]
    .filter(row=>row.id!==b.id).sort((a,b)=>a.user-b.user)
  const restricted=new Set(access.limitedWork)
  const cache=new Map()
  function material(row) {
    if (row.items) return {items:row.items}
    if (cache.has(row.id)) return cache.get(row.id)
    const batch=store.batch(row.id)
    const sameClient=row.client===b.client && row.session===(actorSession??b.session)
    const expanded=!restricted.has(row.id) && (b.client===batch.client || sameClient ||
      access.recipient===b.client && access.approval)
    const work=expanded?checkedWork(store,t,batch):{items:[]}
    const result={...work,items:[...records(row),...work.items].sort((a,b)=>a.id-b.id)}
    cache.set(row.id,result)
    return result
  }
  function byId(id) {
    check(Number.isSafeInteger(id) && id>0,'原文编号无效')
    const ref=store.one('SELECT batch FROM original WHERE id=? AND thread=?',id,t.id)
    const row=ref && rows.find(r=>r.id===ref.batch)
    check(row,denied)
    const item=material(row).items.find(item=>item.id===id)
    check(item,denied)
    return {row,item}
  }
  if (request.search) {
    const term=queryText(request.search).toLowerCase()
    const before=request.before??Number.MAX_SAFE_INTEGER
    check(Number.isSafeInteger(before) && before>0,'历史检索游标无效')
    const matches=[]
    // Keep progress separate from accepted results unless specifically
    // requested. A chatty progress stream must not displace conclusions.
    for (const row of rows.toReversed()) {
      for (const item of material(row).items) {
        const {id,actor,role,kind,text,current}=item
        if (id>=before || (kind==='progress' && !request.progress) ||
            request.actor && actor!==request.actor || request.kind && kind!==request.kind) continue
        const at=text.toLowerCase().indexOf(term)
        if (at<0) continue
        matches.push({id,batch:row.id,actor,kind,role,current,round:row.number,
          ...(item.status?{status:item.status,note:item.note}:{}),
          snippet:text.slice(Math.max(0,at-70),at+term.length+100).toWellFormed()})
      }
      if (matches.length>12) break
    }
    out.history=matches.sort((a,b)=>b.id-a.id).slice(0,12)
    if (matches.length>12) out.nextSearch=out.history.at(-1).id
  }
  for (const field of ['record','receipt']) if (request[field]!=null) {
    if (field==='record' && request.record==='previous') {
      const previous=rows.findLast(row=>row.cursor)
      if (!previous) { out.record=null; continue }
      const answer=records(previous).at(-1)
      out.record=pageItem(answer,previous,request)
      continue
    }
    const {row,item}=byId(request[field])
    if (field==='receipt') check(item.kind==='receipt' && item.current,'回执不属于本次授权的项目或已被新版本替代')
    out[field]=pageItem(item,row,request)
    if (item.kind==='receipt') out[field].revision??=store.batch(row.id).verified?.revision
  }
  for (const field of ['round','source']) if (request[field]!=null) {
    const ref=request[field]
    if (field==='source' && Number.isSafeInteger(ref)) {
      const {row,item}=byId(ref)
      out.source=pageItem(item,row,request)
      continue
    }
    const row=rows.find(r=>field==='round'?r.number===ref:r.id===ref)
    check(row,denied)
    const {items,delivery}=material(row)
    const subset=items.filter(i=>(!request.actor || i.actor===request.actor) && (!request.kind || i.kind===request.kind))
    check(subset.length,denied)
    const lines=subset.map(i=>['#'+i.id,i.actor,i.role,i.kind,
      i.current===false?'旧版本，仅供追溯':'',i.note??''].filter(Boolean).join(' ')+'\n'+i.text)
    if (delivery && !request.actor && !request.kind) lines.push('当时写后核验记录（不代表当前版本）\n'+JSON.stringify(delivery))
    out[field]={...page(lines.join('\n\n'),row.user,'project',request),round:row.number,batch:row.id,
      ids:subset.map(i=>i.id)}
  }
  return out
}

// Literal search within this batch's existing file gate. A review sees its
// frozen revision. Every included file retains the same version checks as
// reading it by name. Deliberately avoid shells, regexes and binary files.
export function codeSearch(ws,b,task,request) {
  const term=queryText(request.code)
  const dirs=[request.path?relativeName(request.path):'']
  const hits=[],seen=new Set()
  let visited=0,scanned=0,skipped=0,partial=false
  walk: while (dirs.length) {
    if (++visited>32) {partial=true;break}
    const dir=dirs.shift()
    const entries=ws.list(dir)
    if (entries.length>=150) partial=true
    if (task?.kind==='review') {
      for (const f of b.proposal.files) {
        if (!f.hash || f.kind === 'dir' || !(dir?f.name.startsWith(dir+'/'):true) || entries.some(e=>e.name===f.name)) continue
        entries.push({name:f.name})
      }
    }
    for (const item of entries) {
      if (item.folder) {dirs.push(item.name);continue}
      if (seen.has(item.name)) continue
      seen.add(item.name)
      if (scanned>=64 || b.sources.length>=112) {partial=true;break walk}
      scanned++
      let text
      try { text=ws.read(item.name,task) }
      catch (error) {
        if (!/敏感凭据|UTF-8|普通文本|文件过大/.test(error.message)) throw error
        skipped++
        continue
      }
      if (!text) continue
      let line=0
      for (const value of text.split('\n')) {
        line++
        const at=value.indexOf(term)
        if (at===-1) continue
        hits.push({path:item.name,line,text:value.slice(Math.max(0,at-100),at+term.length+100).toWellFormed()})
        if (hits.length>=40) {partial=true;break walk}
      }
    }
  }
  return {hits,scanned,skipped,partial:partial||skipped>0}
}
