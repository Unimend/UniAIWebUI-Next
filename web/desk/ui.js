export function checkLabel(checks) {
  if (!checks.every(c=>c.ok)) return '有检查未通过'
  const n=checks.filter(c=>!c.integrityOnly).length
  if (!n) return '文件版本已核对 · 未运行静态检查'
  if (n<checks.length) return '文件版本已核对 · '+n+' 个文件通过指定检查'
  return '指定检查通过'
}

const drawings = {
  terminal:'<rect x="2.5" y="4" width="19" height="16" rx="3"/><path d="m6 9 3 3-3 3m6 0h5"/>',
  account:'<circle cx="12" cy="8" r="3.2"/><path d="M5.5 19.5a6.5 5 0 0 1 13 0"/><circle cx="12" cy="12" r="10"/>',
  brand:'<path stroke-width="2.4" d="M4 7v7a6 6 0 0012 0V5M8 5v7a6 6 0 0012 0V3"/>',
  new:'<path d="M12 4H6a3 3 0 00-3 3v11a3 3 0 003 3h11a3 3 0 003-3v-6M10 14l1-4 8-8 3 3-8 8z"/>',
  folder:'<path d="M3 6a2 2 0 012-2h5l2 3h7a2 2 0 012 2v9a2 2 0 01-2 2H5a2 2 0 01-2-2z"/>',
  folderPlus:'<path d="M3 6a2 2 0 012-2h5l2 3h7a2 2 0 012 2v9a2 2 0 01-2 2H5a2 2 0 01-2-2zM12 10.5v6m-3-3h6"/>',
  plus:'<path d="M12 5v14M5 12h14"/>',
  panel:'<rect x="2.5" y="4" width="19" height="16" rx="3"/><path d="M9 4v16"/>',
  chat:'<path d="M21 11.7c0 4.8-4 8.3-9 8.3a9.5 9.5 0 01-4-.9l-5 1 1.3-4.6A8 8 0 013 11.7C3 7 7 3.5 12 3.5S21 7 21 11.7Z"/>',
  archive:'<path d="M4 9v10a1 1 0 001 1h14a1 1 0 001-1V9M3 4h18v5H3zm7 9h4"/>',
  help:'<circle cx="12" cy="12" r="9"/><path d="M9.5 9a2.6 2.6 0 015 .7c0 2.3-2.5 2-2.5 4m0 2.6v.1"/>',
  external:'<path d="M7 17L18 6M8 6h10v10"/>', up:'<path stroke-width="2.2" d="M12 19V5m-7 7 7-7 7 7"/>',
  down:'<path d="M12 5v14m-7-7 7 7 7-7"/>', stop:'<rect x="6" y="6" width="12" height="12" rx="2" fill="currentColor"/>',
  close:'<path d="M6 6l12 12M6 18 18 6"/>', right:'<path d="m9 6 6 6-6 6"/>', select:'<path d="m6 9 6 6 6-6"/>',
  search:'<circle cx="10" cy="10" r="6.6"/><path d="m15 15 5 5"/>',
  file:'<path d="M6 3h8l5 5v13H6zM14 3v5h5M9 12h7m-7 4h5"/>',
  settings:'<path d="M3 7h5m4 0h9M3 17h9m4 0h5"/><circle cx="10" cy="7" r="2.5"/><circle cx="14" cy="17" r="2.5"/>',
  check:'<path d="m5 12 4 4 10-10"/>',
  code:'<path d="m7 6-5 6 5 6M17 6l5 6-5 6M14 4l-4 16"/>',
  box:'<path d="m12 2 9 5v10l-9 5-9-5V7zM3 7l9 5 9-5m-9 5v10"/>',
  play:'<path d="M7 4l12 8-12 8z"/>',
  copy:'<rect x="8" y="8" width="12" height="13" rx="2"/><path d="M15 5V3H4v12h1"/>',
  clock:'<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  book:'<path d="M5 5a2 2 0 012-2h12v17H7a2 2 0 01-2-2zm0 13a2 2 0 012-2h12M9 7h6"/>',
  branch:'<circle cx="6" cy="5" r="2"/><circle cx="6" cy="19" r="2"/><circle cx="18" cy="6" r="2"/><path d="M6 7v10m0-2q12 0 12-7"/>'
}
export const $ = id => document.getElementById(id)
export const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c])
export const icon = name => `<svg aria-hidden="true" width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linejoin="round" stroke-linecap="round">${drawings[name] || drawings.box}</svg>`
export const button = (op,label,symbol='',attrs='',cls='') => `<button data-op="${op}" class="${cls}" ${attrs}>${symbol ? icon(symbol) : ''}${esc(label)}</button>`
export const tool = (op,name,label) => button(op,'',name,`aria-label="${esc(label)}" title="${esc(label)}"`)
export const fmt = n => n == null ? '未知' : n.toLocaleString('zh-CN')
export const elapsed = n => n == null ? '—' : n < 1000 ? n + ' ms' : (n/1000).toFixed(1) + ' 秒'
export const time = ms => new Date(ms).toLocaleString('zh-CN',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit',hour12:false})
// A turn receives its permanent ID at dispatch. Later progress records belong
// above that answer, even after the conversation is reopened.
export function groupProgress(records) {
  const groups=new Map(records.filter(r=>r.kind==='turn').map(r=>[r.id,[]]))
  return records.filter(row=>{
    if (row.kind!=='progress' || !groups.has(row.meta.call)) return true
    groups.get(row.meta.call).push(row)
    return false
  }).map(row=>({row,progress:groups.get(row.id)??[]}))
}
export const labels = { assessing:'AI 审批中',withdrawn:'已撤回', thinking:'管家处理中', working:'助手工作中', reviewing:'只读审查中', approval:'待审批', publishing:'写入核验中',closing:'管家收尾中',done:'已完成', stopped:'已停止',rejected:'已拒绝',cancelled:'已取消',blocked:'已暂停', uncertain:'待核对', interrupted:'已中断', 'memory-pending':'收尾待核对',conflict:'版本冲突',stopping:'停止中',waiting:'等待中',failed:'失败',running:'执行中',delivered:'已送达',queued:'已排队',sending:'发送中',streaming:'输出中' }
export const active = state => ['thinking','assessing','working','reviewing','publishing','closing','running','stopping','streaming'].includes(state)
export function taskLabel(batch) {
  if (batch.state!=='working') return labels[batch.state] || batch.state
  if (batch.activeTool) return batch.activeTool.tool==='browser'?'工程验收中':'运行工程工具'
  const assistants=batch.roles.slice(1).filter(r=>!r.retired && r.status==='running')
  if (!assistants.length) return '管家处理中'
  return (batch.roles[0]?.responding?'管家与 ':'')+assistants.length+' 位助手工作中'
}
export function tokenLabel(item,active=false,short=false) {
  const unit=short?'':' Token'
  if (Number.isSafeInteger(item.tokens)) return fmt(item.tokens)+unit
  if (Number.isSafeInteger(item.reportedTokens))
    return (short?'≥ ':'已回报 ')+fmt(item.reportedTokens)+unit
  if (active) return short?'…':'等待用量'
  return short?'—':'用量未知'
}
export const status = (state,label) => `<span class="state ${active(state)?'pulse':''}" data-state="${esc(state)}">${esc(label ?? labels[state] ?? state)}</span>`
export function logo() {
  return `<svg aria-hidden="true" class="hero-logo" width="64" height="60" viewBox="0 0 64 60" fill="none"><path stroke="currentColor" stroke-width="5" stroke-linecap="round" d="M10 16v17a15 15 0 0030 0V10M22 10v17a15 15 0 0030 0V4"/></svg>`
}
// Compare elapsed spans, not model token rates. Exclude idle time between
// disjoint intervals and do not count a triple overlap as three separate pairs.
export function schedule(roles) {
  const jobs = roles.filter(r=>Number.isSafeInteger(r.started) && Number.isSafeInteger(r.ended)
    && r.ended>r.started && r.status==='done').sort((a,b)=>a.started-b.started)
  if (jobs.length<2) return null
  const start=jobs[0].started
  let edge=start,total=0,busy=0
  for (const r of jobs) {
    total+=r.ended-r.started
    busy+=Math.max(0,r.ended-Math.max(edge,r.started))
    edge=Math.max(edge,r.ended)
  }
  const span=edge-start
  return {total,busy,span,overlap:total-busy,rows:jobs.map(r=>({
    id:r.id,role:r.role,duration:r.ended-r.started,
    left:(r.started-start)*100/span,width:(r.ended-r.started)*100/span
  }))}
}

// Render the body of successful read-only replies as ordinary text. The
// original envelope remains available for exact inspection. Never render
// embedded HTML, treat file text as commands or promote a partial response.
export function readReply(row) {
  const raw=row.output
  const fallback='<pre>'+esc(raw || labels[row.meta.state] || '待核对')+'</pre>'
  if (!raw || !['read','gate'].includes(row.meta.stage) || row.meta.state!=='done' || row.meta.superseded) return fallback
  let result
  try { result=JSON.parse(raw) } catch { return fallback }
  if (!result || result.action || result.files || typeof result.summary!=='string' ||
    !result.summary.trim() || result.details!=null && typeof result.details!=='string') return fallback
  const evidence=result.details?'<div class="tiny">完整依据</div><pre>'+esc(result.details)+'</pre>':''
  return '<pre>'+esc(result.summary)+'</pre>'+evidence+
    '<details><summary>客户端原文</summary>'+fallback+'</details>'
}
