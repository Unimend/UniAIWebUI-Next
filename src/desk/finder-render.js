import {basename} from 'node:path'
import {check,sha} from '../common.js'
import {relativeName} from '../executor/files.js'
import {pastDelivery} from './delivery.js'
import {memoryHistory} from './project-memory.js'
import {assistantWork} from './project-history.js'
import {structured} from './plan.js'

// This is a disposable, readable view of the ledger. Only visible dialogue
// fields are selected. Never read a project file, prompt or workspace here.
function checkSummary(checks) {
  const selected=checks.filter(c=>!c.integrityOnly)
  if (!checks.some(c=>c.integrityOnly)) return '程序检查　'+checks.filter(c=>c.ok).length+' / '+checks.length+' 项通过'
  const scope=selected.length?'指定静态检查 '+selected.filter(c=>c.ok).length+' / '+selected.length+' 项通过':'未运行静态检查'
  return '文件版本已核对　'+checks.length+' 个文件 · '+scope
}
const two=n=>String(n).padStart(2,'0')
export function localStamp(time) {
  const d=new Date(time)
  check(Number.isSafeInteger(time) && Number.isFinite(d.valueOf()),'原文缺少本地时间')
  return [d.getFullYear(),two(d.getMonth()+1),two(d.getDate())].join('-')+' '+
    [two(d.getHours()),two(d.getMinutes()),two(d.getSeconds())].join(':')
}
const kinds={fact:'事实',decision:'决定',rule:'规则'}
const state={
  assessing:'AI 审批中',thinking:'管家处理中',working:'助手处理中',reviewing:'审查中',approval:'等待审批，尚未写入',
  publishing:'正在核实写入',closing:'收尾中',done:'完成',rejected:'已拒绝，未写入',stopped:'已停止',
  interrupted:'已中断',conflict:'版本冲突',uncertain:'结果不明，待核对',blocked:'未完成',
  'memory-pending':'收尾待核对',failed:'失败',waiting:'等待中',running:'执行中',stopping:'停止中'
}
const notes={withdrawn:'已撤回，未发送',delivered:'已送达',uncertain:'送达不明',queued:'排队中',sending:'发送中',stopped:'未发送'}
const verdict={pass:'通过',return:'退回',unknown:'待核对'}
const operation={created:'新增',modified:'修改',deleted:'删除',mkdir:'新建目录'}
const notice='由 UniAI 根据本机原始记录生成，修改此文件不会改变对话、记忆或工程。'
const withheld='〔涉及敏感内容或工程正文，未在访达展开〕'
const protectedText=/(?:-----BEGIN [^-\r\n]*PRIVATE KEY-----|\bBearer\s+\S+|\b(?:sk-|gh[pousr]_|xox[baprs]-|AIza|ya29\.|AKIA)[\w.\-=+/]{6,}|(?:https?|ssh):\/\/[^/\s:]+:[^/\s]+@|(?:api[ _-]?key|password|secret|authorization|credential|(?:access|refresh|auth|id)?[ _-]?token|private[ _-]?key|cookie|密码|口令|密钥|私钥|凭据|验证码|授权码|令牌)["']?\s*(?:[=:：]|为|是|\s+)\s*["']?\S+|(?:^|[\\/\s])(?:\.env(?:\.[^/\s]+)?|\.codex|\.gemini|\.grok|\.ssh|\.aws|\.config|auth\.json|credentials\.json|config\.toml|\.npmrc|\.netrc|id_rsa|keychains)(?:[\\/\s"'，。]|$)|(?:不要|请勿|禁止|别)(?:再|把这[句段])?(?:存档|归档|记录|公开)|\u0000)/iu
const code=/(?:\x60\x60\x60|<!doctype\s+html|<html\b|<script\b|^\s*\*\*\* Begin Patch|"files"\s*:\s*\[|"edits"\s*:\s*\[)/imu
function hidden(value) {
  const s=String(value??'').normalize('NFKC')
  return protectedText.test(s) || code.test(s)
}
function prose(value,known) {
  if (typeof value!=='string' || !value.trim()) return ''
  if (hidden(value)) return withheld
  if (known?.size) {
    const whole=s=>known.has(sha(s)) || known.has(sha(s+'\n'))
    if (whole(value) || (value.includes('\n') && value.split('\n').some(line=>line.length>=8 && whole(line)))) return withheld
  }
  return value.replace(/[\u202a-\u202e\u2066-\u2069]/gu,'')
}
function label(value,fallback) {
  if (typeof value!=='string' || hidden(value)) return fallback
  const s=value.normalize('NFC').replace(/[\p{C}./\\:*?"<>|~]+/gu,' ').replace(/\s+/g,' ').trim()
  return [...s].slice(0,28).join('').trim()||fallback
}
const tag=id=>sha(String(id)).slice(0,12)
const suffix=(label,id)=>label+' · '+tag(id)
export const projectName=t=>suffix(label(basename(t.path),'本地项目'),t.id)
export const conversationName=(t,first)=>suffix(label(t.title!==basename(t.path)?t.title:first,'项目管家对话'),t.id)
const roleName=(job,b)=>label(job.role,'助手')+' · '+label(job.id,'任务')+' · '+tag(b.id+'/'+job.id)
const client=id=>({local:'离线演练',codex:'Codex',gemini:'Gemini',grok:'Grok'})[id]??label(id,'客户端')

export function memoryText(store,t) {
  const history=memoryHistory(t)
  const lines=['项目长期记忆 · '+label(basename(t.path),'本地项目'),notice,
    '跨日期共用。核对具体事实时请以对应原文和交付版本为准。']
  for (const active of [true,false]) {
    const rows=history.filter(m=>m.active===active)
    if (!active && !rows.length) continue
    lines.push('',active?'当前有效':'历史版本 · 已失效，仅供追溯')
    if (!rows.length) lines.push('暂无已确认的项目记忆。')
    for (const m of rows) {
      const source=m.source==='user'?(m.curator?'用户原句 · 管家整理':'用户确认'):m.source==='kernel'?'核验记录':'管家'
      const time=m.time?localStamp(m.time):''
      const refs=[]
      for (const id of [m.cursor,m.basis].filter(Number.isSafeInteger)) {
        const r=store.one('SELECT created FROM original WHERE id=? AND thread=?',id,t.id)
        if (r) refs.push((id===m.basis?'方案':'来源')+' #'+id+' · '+localStamp(r.created))
      }
      lines.push('','V'+m.version+' '+kinds[m.kind]+' · '+prose(m.topic)+' · '+source+(time?' · '+time:''),
        prose(m.text),[...refs,m.revision?'当时交付 '+m.revision.slice(0,12):'',
          m.target?'关联 V'+m.target:'',m.supersededBy?'由 V'+m.supersededBy+' 取代':'',
          m.mergedInto?'归入 V'+m.mergedInto:''].filter(Boolean).join(' · '))
    }
  }
  return lines.join('\n').trimEnd()+'\n'
}

function reply(row,b,job,known,accepted) {
  if (row.kind==='progress') {
    const call=row.meta.call
    if (job ? !accepted.has(call) : ![b.managerCall,b.answer].includes(call)) return
    return ['公开进度 · 不能作为结论',prose(row.output,known)]
  }
  const m=row.meta
  if (row.kind!=='turn' || !m.done || m.state!=='done' || m.superseded) return
  const result=structured(row.output)
  if (result?.action==='inspect') return
  if(job?.kind==='gate' && m.stage==='gate' && job.status==='done' && row.id===job.call &&
      job.sourceHash===sha(row.output) && result?.revision===job.input && result?.summary===job.receipt)
    return ['独立审批 · '+(result.verdict==='approve'?'建议通过':'交给用户决定'),prose(result.summary,known)]
  if (!job) {
    if (row.id===b.answer && m.visible) {
      if (typeof result?.answer==='string') return ['管家 · '+client(m.client),prose(result.answer,known)]
      if ((result==null || typeof result!=='object') && !/^\s*(?:\{|\x60\x60\x60json)/i.test(row.output))
        return ['管家 · '+client(m.client),prose(row.output,known)]
    }
    if (m.visible && row.id===b.managerCall && result?.action==='plan') return ['管家派单',prose(result.summary,known)]
    return
  }
  const item=accepted.get(row.id)
  if (!item || item.actor!==job.id) return
  const status=item.task==='review'?'审查'+(verdict[item.verdict]??'待核对')+' · '+item.revision.slice(0,12):
    job.retired?'未采用的回执':item.current?'本次回执':'历史回执 · 已有后续版本'
  const fields=item.task==='read' && typeof result?.details==='string'?
    [result.summary,result.details]:[item.text]
  return ['第 '+item.attempt+' 次 · '+status,fields.map(value=>prose(value,known)).filter(Boolean).join('\n')]
}

function checkedDelivery(store,t,b) {
  if (!b.verified) return
  let record
  try {
    record=pastDelivery(store,t,b)
    check(store.one("SELECT 1 FROM journal WHERE thread=? AND batch=? AND kind='verified' AND json_extract(data,'$.revision')=?",
      t.id,b.id,b.verified.revision),'缺少核验依据')
  } catch {return null}
  return record
}

function verification(record,b,day,actor) {
  if (!b.verified || localStamp(b.verified.time).slice(0,10)!==day) return {lines:[]}
  if (!record) return {lines:['核验依据不完整，请在工作台核对。']}
  const lines=[],changes=[]
  for (const f of record.changes) {
    const author=b.proposal.files.find(o=>o.name===f.name)?.actor
    if (actor && author!==actor && actor!=='review') continue
    const person=author==='manager'?{role:'项目管家'}:b.tasks.find(j=>j.id===author)
    let name
    try { name=prose(relativeName(f.name)) } catch {name=withheld}
    if (name!==withheld && name===f.name) changes.push({name,action:f.action,hash:f.sha256})
    lines.push(operation[f.action]+'　'+name+'　·　'+label(person?.role,'助手')+' '+label(author,'任务')+
      (f.sha256?'　·　文件版本 '+f.sha256.slice(0,12):''))
  }
  if (!lines.length) return {lines:[]}
  return {delivery:{time:record.verifiedAt,revision:b.verified.revision,changes},
    lines:['',localStamp(record.verifiedAt)+'　T05 已写入并核验 · 当时版本 '+b.verified.revision,
    '以下为当时工程相对路径，后续版本可能已经变化。',...lines]}
}

export function renderBatch(store,t,b,topic) {
  check(b.thread===t.id && b.folder===t.folder,'档案批次归属不符')
  const entries=store.rows(`SELECT id,actor,kind,created,meta,
    CASE WHEN kind IN ('user','note') THEN input ELSE '' END AS body,
    CASE WHEN kind IN ('turn','progress') THEN output ELSE '' END AS output
    FROM original WHERE thread=? AND batch=? ORDER BY id`,t.id,b.id)
  const jobs=[...b.tasks,...(b.retiredTasks??[]),b.reviewer,b.approver].filter(Boolean)
  // A turn's original is allocated before dispatch. Display its answer
  // at the actual receipt time, even if the response crossed midnight.
  const receipts=new Map(store.rows("SELECT time,data FROM journal WHERE thread=? AND batch=? AND kind='receipt' ORDER BY seq",
    t.id,b.id).map(row=>{const item=JSON.parse(row.data);return [item.id,{...item,time:row.time}]}))
  const accepted=new Map(assistantWork(store,t,b,{partial:true}).map(item=>[item.id,item]))
  const known=new Set([...b.sources,...(b.proposal?.files??[]),...jobs.flatMap(j=>j.outputs??[])].map(f=>f.hash).filter(Boolean))
  const parts=new Map()
  function bucket(time,job) {
    const day=localStamp(time).slice(0,10)
    const key=day+'/'+(job?.id??'manager')
    if (!parts.has(key)) parts.set(key,{day,job,items:[]})
    if (job) bucket(time)
    return parts.get(key).items
  }
  bucket(b.created)
  if (b.ended) bucket(b.ended)
  if (b.verified) bucket(b.verified.time)
  for (const job of jobs) {
    bucket(job.started??b.created,job)
    if (job.ended) bucket(job.ended,job)
    if (b.verified && ['write','review'].includes(job.kind)) bucket(b.verified.time,job)
  }
  for (const row of entries) {
    row.meta=JSON.parse(row.meta)
    const job=jobs.find(j=>j.id===row.actor)
    if (row.actor!=='manager' && !job) continue
    const note=b.notes.find(n=>n.id===row.id && n.actor===row.actor)
    const event=row.kind==='user' && b.user===row.id && !job?['用户',prose(row.body,known)]:
      row.kind==='note' && note?['用户补话 · '+(notes[note.status]??'待核对'),prose(row.body,known)]:
      reply(row,b,job,known,accepted)
    if (!event?.[1]) continue
    const receipt=row.kind==='turn'?receipts.get(row.id):undefined
    if (row.kind==='turn' && (!receipt || receipt.actor!==row.actor || receipt.sourceHash!==sha(row.output))) continue
    const when=receipt?.time??row.created
    bucket(when,job).push({when,id:row.id,title:event[0],text:event[1]})
    if (row.id===b.answer && !job && b.memory==='skipped')
      bucket(when).push({when,id:row.id,title:'平台核对',text:'本轮长期记忆未写入，原文已保留。'})
    const item=accepted.get(row.id)
    if (item?.task==='review') {
      const summary='T04 '+label(job.role,'审查')+' · '+(verdict[item.verdict]??'待核对')+' · '+item.revision.slice(0,12)
      const proof=[]
      if (item.revision===b.proposal?.revision) {
        const checks=b.proposal.checks
        const via=[...new Set(checks.map(c=>c.via).filter(v=>['Codex · command/exec','Codex · fs/readFile'].includes(v)))]
        proof.push(checkSummary(checks)+(via.length?'　'+via.join('、'):''))
      }
      bucket(when).push({when,id:row.id,title:summary,text:proof.join('\n')})
    }
  }
  const files=[],record=checkedDelivery(store,t,b)
  for (const {day,job,items} of parts.values()) {
    const path=[day,topic]
    const clock=localStamp(b.created)
    const lines=[day+'　'+(job?'助手 · '+label(job.role,'助手')+' · '+label(job.id,'任务'):'项目管家 · 对话原文'),
      '请求时间 '+clock+' · '+client(job?.client??b.client)+' · 批次 '+tag(b.id),notice,'']
    if (job) {
      path.push('助手',roleName(job,b),'原文与回执.txt')
      lines.push('职责　'+prose(job.brief,known),'状态　'+(state[job.status]??'待核对')+(job.retired?' · 未采用':''))
    } else {
      path.push(clock.slice(11).replaceAll(':','-')+' · '+tag(b.id)+' · 对话原文.txt')
      lines.push('批次状态　'+(state[b.state]??'待核对'))
      if (b.aiApproval) lines.push('AI 审批　'+(b.aiApproval.status==='approved'?'已批准':'请用户核对')+' · '+prose(b.aiApproval.reason,known))
      for (const item of b.tools??[]) lines.push('工程操作　'+prose(item.tool,known)+' · '+(item.ok?'通过':'未通过')+(item.ms!=null?' · '+item.ms+' ms':''))
      if (b.strategy==='manager') {
        if (b.author) lines.push('管家亲自开发　'+b.author.outputs.length+' 个候选文件')
        if (b.afterPass) lines.push('管家决定　指定检查通过后申请审批')
        if (b.proposal) lines.push(checkSummary(b.proposal.checks)+
          (b.reviewRequired?'':' · 未请求独立 AI 审查'))
        if (b.unpublished) lines.push('候选未提交，工程未写入。')
      }
      for (const j of jobs) lines.push('助手　'+roleName(j,b)+'　'+(state[j.status]??'待核对')+(j.retired?' · 未采用':'')+'　'+prose(j.brief,known))
      if (b.decision?.allow===false) lines.push(localStamp(b.decision.time)+'　用户拒绝，工程未写入。')
      if (b.verified && localStamp(b.verified.time).slice(0,10)!==day)
        lines.push('交付核验见 '+localStamp(b.verified.time).slice(0,10)+' 的同一批次。')
    }
    const proof=verification(record,b,day,job?.id)
    for (const e of items.sort((a,b)=>a.when-b.when || a.id-b.id))
      lines.push('',localStamp(e.when)+'　'+e.title+'　#'+e.id,...(e.text?[e.text]:[]))
    lines.push(...proof.lines)
    files.push({parts:path,actor:job?.id??'manager',day,delivery:proof.delivery,text:lines.join('\n').trimEnd()+'\n'})
  }
  return files
}
