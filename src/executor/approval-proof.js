import { check, sha } from '../common.js'
import { readText } from './files.js'

// The project owner opts in. The writer cannot choose the policy, approving
// actor, provider, workspace, revision or publication key.
export const approverID='uniai-approval'
const limited=/^(?:(?:[\p{L}\p{N}_ -]+\/)*[\p{L}\p{N}_ .-]+)\.(?:html?|css|scss|md|txt|vue|svelte|tsx?|jsx?|mjs)$/iu
const limitedDir=/^(?:[\p{L}\p{N}_ -]+\/)*[\p{L}\p{N}_ -]+$/u
const sensitive=/(?:^|\/)(?:package(?:-lock)?|public-key|credential|conf(?:ig)?(?:uration)?|accounts?|private|billing|auth(?:entication)?|permissions?|payment|webpack|vite\.config|rollup\.config|scripts?|servers?|backend|api|infra|deploy|hooks?|migrations?|ci|admin|bin|dockerfile|service-worker|sw)(?:[.\/_-]|$)|\.config\.|\.min\./i

export const candidateVersion=files=>sha(JSON.stringify(files.map(f=>[f.name,f.hash]).sort((a,c)=>a[0].localeCompare(c[0]))))
function lastChecks(b){
  return [...new Map((b.tools??[]).map(result=>[result.tool,result])).values()]
}
export function manualReason(b,t) {
  if(t.approvalMode!=='ai' || b.approvalMode!=='ai' || t.permission!=='confirm')return '本项目使用人工审批'
  if(b.client==='local')return '离线演练没有独立 AI 审批人'
  if(b.attachmentProof)return '本轮有附件，独立审批人不接收附件原件，请你核对。'
  if(b.cancelled || b.partialStop || b.notes.some(n=>!['delivered','withdrawn'].includes(n.status)))return '有未确认的补话或取消请求'
  const files=b.proposal.files
  const latest=lastChecks(b)
  if(latest.some(x=>!x.ok))return '仍有未通过的工程操作，需人工核对'
  if(latest.some(x=>['browser','dev','test','build','preview','unity'].includes(x.tool) && x.version!==candidateVersion(files)))
    return '工程检查后候选内容有变化，需重新检查或由你确认'
  if(files.some(f=>f.hash===null || f.before && !f.bytes))return '删除或清空文件需你确认'
  if(files.some(f=>(f.kind==='dir'?!limitedDir.test(f.name):!limited.test(f.name))||sensitive.test(f.name)))return '涉及配置、程序入口或超出自动审批范围的文件'
  if(files.some(f=>b.sources.some(s=>s.name===f.name && (s.mode & 0o111))))return '可执行文件需你确认'
  if(files.length>12 || files.reduce((n,f)=>n+f.bytes,0)>96*1024)return '超过小型改动的自动审批范围'
  return ''
}
// A successful exit code alone says nothing about which interactions were
// checked. Include structured WebKit evidence in the signed-off packet,
// without forwarding page contents, console output or server addresses.
export function operationEvidence({tool,ok,hash,version,steps,metrics}) {
  const item={tool,ok,hash,version}
  if (tool==='browser' || tool==='dev') {
    if (steps?.length) item.steps=steps.map(({click,expect})=>({click,expect}))
    if (metrics?.length) item.screens=metrics.map(({width,height,meaningful,overflow,errors,brokenImages,passed,fault})=>
      ({width,height,meaningful,overflow,errors,brokenImages,passed,fault}))
  }
  return item
}
export function approvalPacket(store,b,workspace) {
  const row=store.entry(b.user)
  check(row.thread===b.thread && row.batch===b.id && row.kind==='user' && row.actor==='manager','审批请求与本项目不符')
  const notes=b.notes.filter(n=>n.status==='delivered').map(n=>{
    const note=store.entry(n.id)
    check(note.thread===b.thread && note.batch===b.id && note.actor===n.actor && note.kind==='note','补话凭证不符')
    return {for:n.actor,text:note.input}
  })
  const files=b.proposal.files.map(f=>{
    if(f.kind==='dir')return {path:f.name,kind:'dir',op:'mkdir',previous:null,proposed:null}
    const before=readText(workspace.base,f.name)
    check(before.hash===f.before,'审批原版校验失败')
    return {path:f.name,previous:before.text,proposed:workspace.candidate(f)}
  })
  const packet={revision:b.proposal.revision,request:row.input,notes,files,checks:b.proposal.checks,
    ...(b.afterPass?.observed.length?{observed:b.afterPass.observed}:{}),
    operations:lastChecks(b).map(operationEvidence)}
  check(Buffer.byteLength(JSON.stringify(packet))<=112*1024,'审批材料过长，需人工核对')
  return packet
}
export const packetDigest=packet=>sha(JSON.stringify(packet))
export function validDecision(value,revision){
  return value && typeof value==='object' && !Array.isArray(value) &&
    Object.keys(value).every(k=>['revision','verdict','summary'].includes(k)) &&
    value.revision===revision && ['approve','manual','reject'].includes(value.verdict) &&
    typeof value.summary==='string' && value.summary.trim() && value.summary.length<=800
}
export function proveApproval(store,b,t,ws,key){
  const a=b.approver,p=b.proposal,reason=manualReason(b,t)
  check(!reason,reason)
  check(key==='ai_'+b.id && a?.id===approverID && a.kind==='gate' && a.status==='done' && a.input===p.revision &&
    a.client===b.client && a.session && a.verdict==='approve' && a.session!==b.session &&
    ![...b.tasks,...(b.retiredTasks??[]),b.reviewer].some(j=>j && (j.id===a.id || j.session===a.session)),
    '审批必须由独立会话完成')
  const active=store.verifiedSession(t,b.id+'/'+a.id,a.client)
  check(active && active.id===a.session && active.cursor===a.call,'审批会话已变化')
  const row=store.entry(a.call)
  const packet=approvalPacket(store,b,ws)
  const digest=packetDigest(packet)
  const receipt=store.one("SELECT data FROM journal WHERE batch=? AND thread=? AND kind='receipt' AND json_extract(data,'$.id')=?",b.id,t.id,a.call)
  const record=store.one("SELECT data FROM journal WHERE batch=? AND thread=? AND kind='ai-start'",b.id,t.id)
  check(digest===a.packet && record && JSON.parse(record.data).packet===digest && receipt && JSON.parse(receipt.data).sourceHash===sha(row.output) &&
    row.actor===a.id && row.kind==='turn' && row.batch===b.id && row.thread===t.id && row.meta.stage==='gate' && row.meta.done &&
    row.meta.inputVersion===p.revision && row.meta.session===a.session && row.meta.client===a.client &&
    !row.meta.superseded && row.input.endsWith('\n'+JSON.stringify(packet)) &&
    a.sourceHash===sha(row.output),'审批依据或回执已发生变化')
  const result=JSON.parse(row.output.trim().replace(/^\x60\x60\x60(?:json)?\s*/i,'').replace(/\x60\x60\x60$/,'').trim())
  check(validDecision(result,p.revision) && result.verdict==='approve' && result.summary===a.receipt,'未收到本版本的明确通过意见')
}
