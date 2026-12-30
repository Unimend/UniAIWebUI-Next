import { $, esc, checkLabel, icon, button, tool, fmt, elapsed, time, labels, active, status, taskLabel, tokenLabel, logo, schedule, groupProgress, readReply } from '/ui.js'
import { rich } from '/markdown.js'
import { previewDocument, interactiveDocument } from '/preview.js'
import { createCommands, createDrafts, scopedStorage } from '/commands.js'
import { attachmentCards,createAttachments } from '/attachments.js'
import { startLive } from '/live.js'
import { createHandoff } from '/handoff-ui.js'
import { createMemory } from '/memory-ui.js'
import { createSubscriptions } from '/subscriptions.js'
import { createClientPicker } from '/client-ui.js'
import { createOutputs } from '/outputs.js'
import { createProjectUI,permissionLabel,projectProgress } from '/project-ui.js'
import { createGlobalSearch } from '/global-search.js'
const small = matchMedia('(max-width: 820px)')
const touch = matchMedia('(pointer: coarse)')
const isWin = /Windows/i.test(navigator.userAgent)
const replay = location.pathname==='/proof'
const workspace=document.querySelector('meta[name="uniai-workspace"]').content
const preferences=scopedStorage(localStorage,workspace)
const session=scopedStorage(sessionStorage,workspace)
const saved = (k,v) => { if (!replay) preferences.setItem(k,v) }
const prior = k => replay ? null : preferences.getItem(k)
let selected = prior('thread') || ''
let view = { threads:[], clients:[], batches:[] }
let cursor = -1, provider = '', target = 'manager', drawer = null, modal = '', pinned=null
let queueChoice = ''
let refreshing = false, revision=0, pending = false, toastTimer
const current = () => view.threads.find(t => t.id === selected)
const batch = id => view.batches.find(b => b.id === id)
const live = () => view.batches.at(-1)?.terminal === false ? view.batches.at(-1) : null
const client = id => view.clients.find(c => c.id === id) ?? { name:'选择客户端' }
const draftId = () => 'uniai.draft.' + (selected || 'new') + '.' + (pinned ? pinned.batch+'.'+target+'.'+pinned.attempt : target)
const input = $('text')
const drafts = createDrafts(session,toast)
for (const el of document.querySelectorAll('[data-icon]')) el.innerHTML = icon(el.dataset.icon)
document.body.classList.toggle('compact',prior('compact') === 'yes')
if (replay) {
  document.body.classList.add('replay')
  document.querySelector('#rail nav').innerHTML='<a class="thread" href="/">'+icon('panel')+'返回工作台</a>'
  document.querySelector('#rail .recent').replaceChildren()
  document.querySelector('[data-op=help]').hidden=true
  $('composer').hidden=true
  $('foot').textContent='真实订阅验收存档　·　只读查看，不会调用模型'
  $('title').textContent='春潮'
} else {
  input.value = drafts.getItem(draftId()) || ''
  if (isWin) {
    const newKbd=document.querySelector('button[data-op=new] kbd')
    const searchKbd=document.querySelector('button[data-op=global-search] kbd')
    const archiveBtn=$('archives')
    if (newKbd) newKbd.textContent='Ctrl N'
    if (searchKbd) searchKbd.textContent='Ctrl K'
    if (archiveBtn) archiveBtn.innerHTML=icon('folder')+'本机档案'
  }
}

async function api(op, data={}) {
  const payload={ op, ...data }
  const body=JSON.stringify(replay ? {op:'proof',body:payload} : payload)
  // Match transport.readBody before issuing an oversized attachment request.
  if ((payload.attachments || payload.body?.attachments) && new TextEncoder().encode(body).length>6*1048576+300000)
    throw Object.assign(new Error('正文、交接与附件合计超过本机传输上限，请减少附件或分段发送。'),{known:true})
  const res = await fetch('/api',{ method:'POST',body,
    headers:{ 'Content-Type':'application/json','X-UniAI-Desk':'2','X-UniAI-Workspace':workspace } })
  const json = await res.json()
  if (!res.ok || json.error) throw Object.assign(new Error(json.error || '服务暂时不可用'),{ known:res.status < 500,workspaceChanged:res.status===409 })
  return json.value
}

const {command, recover, pendingKey} = createCommands({
  storage:session,send:body=>api('command',{body}),lookup:key=>api('lookup',{key})
})
const handoffs=createHandoff({api,command,client,showModal,side,current,refresh,toast,getDrawer:()=>drawer})
const memories=createMemory({api,command,refresh,side,showModal,current,client,isBusy:()=>!!(live()||view.summaryJob)})
const picker=createClientPicker({api,showModal,current,client,provider:()=>provider,renderComposer})
const accounts=createSubscriptions({api,showModal,refresh,clients:()=>view.clients,blocked:()=>!!(live()||pending||view.summaryJob),
  choose:id=>{
    provider=id
    if (!current()) saved('preferred',id)
    render()
    input.focus()
  }})
let archives
async function showArchive(el) {
  archives??=(await import('/archive-ui.js')).createArchives({api,side,current,getDrawer:()=>drawer,toast})
  return archives(el)
}
const outputs=createOutputs({api,side,toast,select})
const uploads=replay?null:createAttachments({api,drafts,toast,showModal,slot:draftId,selected:()=>selected,batch,resize,
  submitting:()=>pending&&!live(),
  blocked:()=>!!(pending||live()||pinned||view.summaryJob),recipient:()=>provider==='local'?provider:client(provider).name})
const historySearch=createGlobalSearch({api,showModal,side,select,threads:()=>view.threads,current})
const engineering=createProjectUI({api,command,current,side,showModal,getDrawer:()=>drawer,busy:()=>!!(live()||view.summaryJob),refresh,toast})
async function recoverCommand() {
  if (!pendingKey()) return
  const receipt = await recover()
  if (!receipt) return
  if (!receipt.accepted) {
    toast('未查到受理记录。没有自动重发，请核对后再试。')
    return
  }
  const {thread,batch:id} = receipt.result ?? {}
  if (thread && id) {
    const snapshot = await api('state',{thread,after:-1,limit:12})
    const b = snapshot.batches?.find(item=>item.id===id)
    if (b) for (const draftThread of [thread,'']) {
      const slot = 'uniai.draft.'+(draftThread||'new')+'.manager'
      const text = drafts.getItem(slot)||''
      const files=uploads.payload(slot)
      if ((text || files.attachments) && await receipt.matchesDraft({op:'send',text,client:b.client,thread:draftThread||undefined,...files})) {
        if (text!==(drafts.getItem(slot)||'') || JSON.stringify(files)!==JSON.stringify(uploads.payload(slot))) break
        uploads.clear(slot,files.attachments)
        drafts.removeItem(slot)
        if (selected===draftThread && target==='manager' && input.value===text) {
          input.value=''
          if (!selected) await select(thread)
        }
        break
      }
    }
  }
  await refresh(true)
  toast('已核对，上一条请求已受理。')
}
function toast(msg) {
  clearTimeout(toastTimer)
  if ($('modal').open) {
    $('dialog-error').textContent=msg
    return
  }
  $('toast').textContent = msg
  $('toast').hidden = false
  toastTimer = setTimeout(() => $('toast').hidden=true, 4800)
}
function end() { $('scroll').scrollTop = $('scroll').scrollHeight }
function nearEnd() { const el = $('scroll'); return el.scrollHeight - el.clientHeight - el.scrollTop < 140 }
function liveFor(id) { return live()?.roles.find(r => r.id === id) }
function resize() {
  input.style.height='auto'
  input.style.height=Math.min(input.scrollHeight,172)+'px'
  const files=uploads?.sync()
  if($('note-actor'))$('note-actor').disabled=pending
  $('send').disabled=!!(pending || files?.loading || view.toolRunning || (files?.damaged && !live()) || view.summaryJob || (!input.value.trim() && !files?.ready) || input.disabled || !provider || (!live() && !client(provider)?.available) ||
    (selected && (!current() || view.thread!==selected)) || pinned?.stale)
}
function queueKey(b){return b?.id+'/'+target+'/'+(liveFor(target)?.attempt??0)}
function noteActions(b,n){
  const r=b.roles.find(x=>x.id===n.actor)
  const canEdit=!replay && live()?.id===b.id && !b.verified && n.status==='queued' && (n.actor==='manager' || ['running','waiting'].includes(r?.status))
  const attr='data-batch="'+esc(b.id)+'" data-actor="'+esc(n.actor)+'" data-id="'+n.id+'" data-attempt="'+(r?.attempt??0)+'"'
  const controls=canEdit?
    (r?.canSteer?button('steer-note','现在发','',attr):'')+
    button('edit-note','修改','',attr)+button('withdraw-note','撤回','',attr):''
  return '<div class="note text-note" data-state="'+esc(n.status)+'"><div class="note-text">补充给 '+esc(r?.role || n.actor)+' · '+
    messageView(n.text,n.id,n.characters)+'</div><div class="note-controls">'+status(n.status)+controls+'</div></div>'
}
function noteBar(b,canNote,role){
  const el=$('target')
  el.hidden=!canNote && !pinned
  if(el.hidden)return
  const roles=b?.roles.filter(r=>r.id==='manager' || !r.retired && r.kind!=='gate' && ['waiting','running'].includes(r.status)) ?? []
  const receiver=roles.length>1?
    '<select id="note-actor" aria-label="补话对象">'+roles.map(x=>'<option value="'+esc(x.id)+'" '+(target===x.id?'selected':'')+'>补给'+esc(x.role)+'</option>').join('')+'</select>':
    '<span>补给'+esc(role?.role)+'</span>'
  const queued=queueChoice===queueKey(b)
  const mode=role?.canSteer?
    '<span class="to-roles" aria-label="补话方式">'+button('note-now','即时补话','','aria-pressed="'+!queued+'"')+
    button('note-later','排队','','aria-pressed="'+queued+'"')+'</span>':
    '<span class="note-hint">'+(role?.status==='waiting'?'随助手首轮送达':'当前步骤结束后送达')+'</span>'
  const html=pinned?.stale?'任务已变更，未发送给'+esc(pinned.name)+tool('untarget','close','回到管家'):receiver+mode
  if(el.noteMarkup!==html){el.noteMarkup=html;el.innerHTML=html}
  const picker=$('note-actor')
  if(picker){picker.disabled=pending;if(picker.value!==target)picker.value=target}
}
function renderComposer() {
  if (replay) return
  const b=live()
  let role=liveFor(target)
  const canNote = b && !b.singleReply && !b.verified && ['thinking','working','reviewing','closing'].includes(b.state)
  if (pinned) {
    const ended=!canNote || pinned.batch!==b.id || !['running','waiting'].includes(role?.status)
    if (!ended && pinned.attempt===0 && role.attempt===1) {
      drafts.removeItem(draftId())
      pinned.attempt=1
      if (input.value) drafts.setItem(draftId(),input.value)
    }
    pinned.stale=ended || pinned.attempt!==role?.attempt
    if (pinned.stale && !input.value) setTarget('manager',false)
  }
  role=liveFor(target)
  const c=client(role?.client || b?.client || provider)
  $('current').innerHTML = `<i class="dot ${c.live ? '':'offline'}"></i>${esc(c.name)}${icon('select')}`
  $('current').disabled = !!b || pending || !!view.summaryJob
  const parameters=$('parameters')
  parameters.hidden=!!b || !c.live || !c.available
  parameters.disabled=pending || !!view.summaryJob
  parameters.textContent=parameters.title=picker.modelLabel(view.choice)
  const job=view.summaryJob, issue=view.unresolved
  const alerts=$('thread-alerts')
  alerts.hidden=!job && !issue
  alerts.innerHTML=(job?`<div>正在整理阶段摘要 · ${job.completed} / ${job.parts} 批${button('handoff-stop','停止','stop','data-id="'+job.id+'"')}</div>`:'')+
    (issue?`<div>${esc(client(issue.client).name)} 有一条结果待核对${button('handoff-review','查看记录','search','data-batch="'+issue.batch+'" data-hash="'+issue.hash+'" data-id="'+issue.call+'"')}</div>`:'')
  handoffs.progress(job)
  $('choices').innerHTML = view.clients.map(x => `<button data-op="model" data-id="${x.id}" ${x.available ? '' : 'disabled'}>
    <span><b>${esc(x.name)}</b><small>${esc(x.detail)}</small></span>${x.id === provider ? icon('check') : ''}</button>`).join('')+
    (view.clients.some(x=>x.phase)?button('subscriptions','订阅登录','account','','login-shortcut'):
      '<p class="client-note">仅启用已核验隔离的客户端。不会使用个人会话目录。</p>')
  noteBar(b,canNote,role)
  input.disabled = !!b && !canNote
  input.placeholder = b?.state === 'approval' ? '请先核对上方变更，再批准或拒绝' :
    b && canNote ? '补充给' + (target === 'manager' ? (current()?.path ? '管家' : '助手') : role?.role) + '…' :
    b ? '等待当前任务结束…' : current()?.path ? '告诉管家你想做什么…' : '输入消息…'
  $('stop').hidden = !b || (!canNote && b.state!=='assessing')
  $('hint').textContent = pinned?.stale ? '未发送' : canNote ? (role?.canSteer && queueChoice!==queueKey(b) ? '即时' : '排队') : current()?.permission === 'read' && current()?.path ? '只读' : ''
  $('foot').textContent = job?'正在后台整理，当前问题仍为草稿':b && canNote ? (role?.canSteer && queueChoice!==queueKey(b)?'Enter 即时补话　·　⌘ / Ctrl + Enter 排队':'已排队的补话可以修改或撤回') : current() && provider!==current().client && view.batches.length?'切换客户端 · 发送前可预览并调整交接内容':c.live ?
    '发送将使用所选客户端的已有订阅' + (current()?.path ? '　·　'+permissionLabel(current()) : '') :
    '离线演练使用本机规则，不消耗订阅'
  if (current()?.path && !b && !job && view.executor?.available===false)
    $('foot').textContent=view.executor.detail
  if (!b && !c.available) $('foot').textContent=c.detail
  if(view.toolRunning) $('foot').textContent='工程工具运行中　·　完成后可发送，草稿已保留'
  $('send').title = canNote ? '发送补充' : '发送'
  resize()
}
function sidebar() {
  if (replay) {
    document.title='春潮 · 协作回放 · UniAI'
    $('type').textContent='只读回放'
    $('tools').innerHTML=tool('search','search','搜索原文')+tool('memory','book','项目记忆')
    document.querySelector('#rail .recent').innerHTML='<div class="label">真实订阅 · 六个批次</div>'+
      view.batches.map((b,i)=>button('jump',b.label,'','data-batch="'+b.id+'"','thread step s'+i)).join('')+
      '<div class="label">已核验的网页</div>'+view.batches.filter(b=>b.verified).map((b,i)=>
        button('preview','第 '+(i+1)+' 版 · 预览','play','data-batch="'+b.id+'" data-path="index.html"','thread')).join('')
    return
  }
  $('proof').hidden=!view.hasReplay
  $('night').hidden=!view.hasNight
  $('archives').hidden=!view.archive
  $('archives').title=view.archive?.problem || '定位本机的项目记忆和对话原文'
  const group = (isProject,id) => {
    const threads=view.threads.filter(t => !!t.path===isProject)
    $(id).innerHTML=threads.map(t => `<button title="${esc(t.path || t.title)}" data-op="select" data-id="${t.id}" class="thread ${t.id===selected ? 'chosen':''}">
      ${icon(isProject?'folder':'chat')}<span>${esc(t.title)}</span>${t.state ? '<i class="activity '+(active(t.state)?'pulse':'')+'"></i>':''}</button>`).join('') ||
      `<small class="empty">${isProject?'尚未打开项目':'暂无对话'}</small>`
  }
  group(true,'projects')
  group(false,'chats')
  const t=current()
  $('title').textContent=t?.title || '新对话'
  $('title').title=t?.path ?? ''
  $('type').textContent=t?.path ? '项目管家' : t ? '独立对话' : ''
  document.title=(t?.title || '本地工作台') + ' · UniAI'
  $('tools').innerHTML=t ? tool('search','search','搜索原文') + (t.path ? tool('files','folder','工程文件') + tool('project-tools','terminal','工程工具') + tool('memory','book','项目记忆') + tool('renew-session','new','重开上下文（清理历史 Token 占用）') + tool('settings','settings','项目权限') : tool('handoff-jobs','book','阶段摘要')) : ''
  if (view.toolRunning || live()?.activeTool) $('tools').querySelector('[data-op=project-tools]')?.classList.add('tool-busy')
}
function welcome() {
  const t=current()
  const project=t?.path
  const example=provider==='local' && project
  return `<div class="welcome">${logo()}
    <h1>${project ? '想在这个项目里做什么？' : '今天想做点什么？'}</h1>
    <p>${project ? esc(t.title) + '　·　' + permissionLabel(t) : '打开一个本机项目，与专属管家协作。也可以直接开始独立对话。'}</p>
    <div class="suggest">
    ${project ? button('files','查看工程文件','folder') + button('project-tools','工程工具','terminal') + button('suggest',example?'创建名为「山间小屋」的网页':'梳理项目结构','branch') + (example?button('suggest','慢速并行检查工程','clock'):'') :
      button('open','选择项目文件夹','folderPlus','','primary') + button('practice','离线试用','play')}
    </div>
    </div>`
}
function messageView(text,id,characters) {
  if (!characters) return esc(text)
  return esc(text.slice(0,420).toWellFormed())+'…'+
    button('record','查看完整消息 · '+fmt(characters)+' 字符','external','data-id="'+id+'"','more-text')
}
function taskView(b) {
  const props=`data-batch="${b.id}"`
  const activity=r=>r.stream || r.error || (r.status==='done' ? r.receipt :
    r.status==='running' ? r.brief || '正在处理' : r.depends?.length ? '依赖 '+r.depends.join('、') : r.brief || '等待调度')
  const rows=b.roles.slice(1).map(r => `<button class="role" data-op="role" ${props} data-actor="${r.id}">
    <span class="role-icon">${icon(r.kind==='write'?'code':['review','gate'].includes(r.kind)?'check':'branch')}</span>
    <span class="role-body"><b>${esc(r.role)}</b> <small class="by">${esc(client(r.client).name)}${r.attempt>1?' · 第 '+r.attempt+' 轮':''}${(r.tokens!=null || r.reportedTokens!=null)?' · '+tokenLabel(r):''}${r.ms!=null?' · '+elapsed(r.ms):''}</small><small>${esc(activity(r))}</small></span>
    ${r.retired?'<small>未采用</small>':status(r.status)}${icon('right')}</button>`).join('')
  const p=b.proposal
  const approval=b.state==='approval'
  const canShow = p && (approval || b.verified || b.terminal || b.state==='uncertain')
  const main = b.roles[0]
  const concurrent=schedule(b.roles.slice(1).filter(r=>r.kind!=='gate'))
  return `<article id="batch-${b.id}" data-state="${esc(b.state)}">
    ${attachmentCards(b.attachments,b.id,b.notDispatched && b.terminal)}
    <div class="user"><span>${messageView(b.input,b.inputId,b.characters)}</span></div>
    <div class="who">${icon('brand')} <b>${replay || current()?.path?'项目管家':'助手'}</b>
      <small>${esc(main.model || client(b.client).name)}</small>${b.state!=='done'?status(b.state,taskLabel(b)):''}</div>
    ${b.description?'<p class="copy">'+esc(b.description)+'</p>':''}
    ${b.orchestration?.unpublished?'<p class="tiny">候选变更已保留在副本中，未写入工程。</p>':''}
    ${rows?'<div class="jobs">'+rows+'</div>':''}
    ${b.notes.map(n=>noteActions(b,n)).join('')}
    ${concurrent?.overlap ? button('usage',concurrent.rows.length+' 项工作 · 并行时长对比','clock',props,'compare') : ''}
    ${b.reviews.map(r=>`<details class="review"><summary>第 ${r.number} 次审查 · ${r.verdict==='pass'?'通过':r.verdict==='return'?'退回':'待核对'}</summary><div class="rendered">${rich(r.summary)}</div></details>`).join('')}
    ${projectProgress(b)}
    ${canShow?`<div class="proposal">
      <div class="proposal-title">${icon('file')}<b>${b.verified?'已核验':approval?'等待你审批':'候选变更'} · ${p.files.length} 个文件</b><code>${p.revision.slice(0,10)}</code></div>
      ${b.orchestration?'<p class="tiny">'+(b.orchestration.own?'管家亲自修改 '+b.orchestration.own+' 个文件 · ':'')+
        (b.orchestration.afterPass?'按管家预设送审 · ':'')+checkLabel(p.checks)+' · '+
        (b.orchestration.review?(b.reviews.some(r=>r.revision===p.revision && r.verdict==='pass')?'独立审查通过':'独立审查未通过本版'):'未请求独立 AI 审查')+'</p>':''}
      ${p.files.map(f=>`<div class="asset"><span>${f.kind==='dir'?'新建目录':!f.before?'新增':!f.hash?'删除':'修改'}</span><b>${esc(f.name)}</b>
        ${f.hash && f.kind!=='dir' && /\.html?$/i.test(f.name)?(!replay && b.verified?button('live-preview','运行网页','play','data-path="'+esc(f.name)+'"','primary')+button('preview','静态预览','code',props+' data-path="'+esc(f.name)+'"'):button('preview','预览','play',props+' data-path="'+esc(f.name)+'"')):''}
        ${!replay && b.verified && f.hash?button('reveal','定位','external','data-path="'+esc(f.name)+'"'):''}</div>`).join('')}
      <div class="line-bar">${button('diff','查看差异','code',props)}${approval?button('reject','拒绝','',props,'danger')+button('diff','审查并写入','',props,'primary'):''}</div>
    </div>`:''}
    ${b.error?'<p class="warning">'+esc(b.error)+'</p>':''}
    ${b.notDispatched?'<p class="tiny">本次消息未发出，原对话已保留。</p>':''}
    ${b.diagnostic && b.diagnostic.status!=='unknown'?'<p class="tiny">'+esc(b.diagnostic.detail)+'</p>':''}
    ${b.issue?.status==='reviewed'?'<p class="tiny">已核对，未重发本次请求。</p>':''}
    ${b.canSummarize ? button('summarize',client(b.client).name+' · 仅重新汇总','book',props,'outline') : ''}
    ${b.retryResume && b===view.batches.at(-1) ? '<p class="tiny">消息还没发给 Codex。请在原客户端结束占用后再试。重连成功后会发送上面这条消息。</p>'+
      button('retry-resume','重连原会话并发送','up',props,'outline') : ''}
    ${b.state==='uncertain'?button('reconcile','核对实际文件','search',props,'outline'):''}
    ${b.state==='memory-pending' && b.retryMemory && view.batches.at(-1)?.id===b.id ?
      button('retry-memory','仅补记忆收尾','book',props,'outline'):''}
    ${b.state==='memory-pending' && b.verified && view.batches.at(-1)?.id===b.id ? `<div class="line-bar">${(b.finishClients||[b.client])
      .filter(id=>client(id).available&&(id===b.client||current()?.collaborators.includes(id)))
      .map(id=>button('finish',client(id).name+' · 仅重做收尾','book',props+' data-id="'+id+'"','outline')).join('')}</div>`:''}
    ${b.state==='uncertain' ? b.observed?.map(f=>`<div class="note">${esc(f.name)} · ${esc(({verified:'已核验',unchanged:'未改变',conflict:'冲突'})[f.state] || '需核对')}</div>`).join('') || '' : ''}
    ${b.memory==='skipped'?'<p class="warning">本轮长期记忆未保存。原文已保留，答复中的记忆说明以平台核对结果为准。</p>':''}
    ${b.answer || b.stream ? '<div class="copy rendered">'+rich(b.answer || b.stream)+'</div>' : ''}
    ${!b.terminal && !b.answer && !b.stream && b.roles.length===1 ? '<div class="waiting"><i></i><i></i><i></i></div>':''}
    <div class="metrics">
      ${b.answer?'<button data-op="copy-answer" '+props+' aria-label="复制答复" title="复制答复">'+icon('copy')+'</button>':''}
      ${button('usage',(Number.isSafeInteger(b.metrics.cached) && b.metrics.cached>0 && Number.isSafeInteger(b.metrics.input) && Number.isSafeInteger(b.metrics.output)?'新增 '+fmt(b.metrics.input+b.metrics.output)+' · 缓存 '+fmt(b.metrics.cached)+' Token':tokenLabel(b.metrics,!b.terminal && !approval))+' · '+(b.end?'用时 '+elapsed(Math.max(0,b.end-b.time)):b.terminal?elapsed(b.metrics.ms):approval?'等待审批':'进行中'),'clock',props)}
      ${button('role',main.progress?'原文 · '+main.progress+' 条进度':'原文','chat',props+' data-actor="manager"')}
      ${!replay && current()?.path && view.archive?button('archives','当天档案','folder',props):''}
      ${main.compactions?'<small>上下文已压缩 '+main.compactions+' 次</small>':''}
      ${b.handoff?button('handoff-receipt',b.handoff==='return'?'接回记录':'交接记录','branch',props):''}
      ${b.memory==='updated'?button('memory','已更新记忆','book'):''}
      ${b.memory==='skipped'?button('evidence','记忆未更新 · 查看原因','book',props):''}
    </div>
    </article>`
}
function render(scroll=false) {
  // Keep a hovered control in place as new messages stream in below it.
  const bottom = scroll || (nearEnd() && (touch.matches || !$('feed').querySelector('button:hover,button:focus-visible')))
  const t=current()
  sidebar()
  if (!replay) accounts.sync()
  if(!replay && drawer?.op==='project-tools') engineering.sync().catch(e=>toast(e.message))
  $('feed').classList.toggle('intro', !view.batches.length)
  const openChecks=new Set([...$('feed').querySelectorAll('article details.project-result[open]')].map(d=>d.closest('article').id+'/'+d.dataset.run))
  $('feed').innerHTML = view.batches.length ? (view.more ? button('older','加载更早批次','clock'):'') + view.batches.map(taskView).join('') : welcome()
  if(openChecks.size)for(const d of $('feed').querySelectorAll('article details.project-result')){
    d.open=openChecks.has(d.closest('article').id+'/'+d.dataset.run)
  }
  renderComposer()
  if (bottom) end()
  if (drawer && ['usage','role'].includes(drawer.op)) updateRole().catch(e=>toast(e.message))
}
async function refresh(force=false,scroll=false) {
  if (refreshing && !force) return
  const n=++revision
  refreshing=true
  try {
    const next=await api('state',{ thread:selected, after:force?-1:cursor })
    if (n!==revision) return
    $('lamp').classList.add('online')
    $('health').textContent=replay?'独立存档 · 只读':'本机运行中'
    if (next.unchanged) return
    if (replay) selected=next.thread
    else if (selected && !next.thread) { selected='';saved('thread','') }
    const last=live()
    if (next.thread && next.thread===view.thread && next.batches?.length) {
      const overlap=view.batches.findIndex(b=>b.id===next.batches[0].id)
      if (overlap>0) {
        next.batches=[...view.batches.slice(0,overlap),...next.batches]
        next.more=view.more
      }
    }
    view={ batches:[],...next }
    if (!provider) provider=current()?.client || prior('preferred') || (next.clients.find(c=>c.available)?.id || 'local')
    if (!selected && !next.clients.some(c=>c.id===provider && c.available)) provider='local'
    if (last && last.id===view.batches.at(-1)?.id && !live() && current()) provider=current().client
    cursor=next.cursor
    render(scroll)
    if (replay && scroll) $('batch-'+view.batches.at(-1).id).scrollIntoView({block:'start'})
  } catch(e) {
    $('lamp').classList.remove('online')
    $('health').textContent=e.workspaceChanged?'工作台已变更，请重新打开':replay?'未找到存档':'重新连接中'
    if (force) toast(e.message)
  } finally { if(n===revision)refreshing=false }
}

async function earlier() {
  const thread=selected,before=view.batches[0].id
  const page=await api('older',{thread,before})
  if (selected!==thread || before!==view.batches[0]?.id) return
  const priorTop=$('batch-'+before).getBoundingClientRect().top
  view.batches=[...page.batches,...view.batches]
  view.more=page.more
  render()
  $('scroll').scrollTop+=$('batch-'+before).getBoundingClientRect().top-priorTop
}
function setTarget(id,focus=true) {
  drafts.setItem(draftId(),input.value)
  target=id
  const role=liveFor(id)
  pinned=id==='manager' ? null : {name:role.role,batch:live().id,attempt:role.attempt,stale:false}
  input.value=drafts.getItem(draftId()) || ''
  if (focus) { renderComposer(); input.focus() }
}
async function select(id,clientId='') {
  handoffs.cancel()
  drafts.setItem(draftId(),input.value)
  target='manager'
  pinned=null
  selected=id
  saved('thread',id)
  provider=clientId
  resize()
  input.value=drafts.getItem(draftId()) || ''
  document.body.classList.remove('expanded')
  closeDrawer()
  $('modal').close()
  await refresh(true,true)
  if (!touch.matches) input.focus()
}
async function send(queue=false) {
  if (replay || $('send').disabled || pending) return
  pending=true
  const b=live(),oldDraft=draftId(),message=input.value
  const oldSelection=selected
  resize()
  try {
    if (message.length>view.inputLimit) {
      let count=0
      for (const _ of message) count++
      if(count>view.inputLimit) throw new Error('消息有 '+fmt(count)+' 个字符，上限为 '+fmt(view.inputLimit)+'。原文已保留，请分段发送。')
    }
    const request=b ? {op:'note',thread:selected,batch:b.id,actor:target,attempt:liveFor(target)?.attempt,text:message,...(queue || queueChoice===queueKey(b)?{queued:true}:{})} :
      {op:'send',thread:selected || undefined,client:provider,text:message,...picker.choice(),...uploads.payload(oldDraft)}
    if (!b && selected && (provider!==current()?.client || view.needsConfirmation || view.unresolved ||
      view.clients.some(c=>c.id===provider && c.temporary))) {
      const consent=await handoffs.confirm(request)
      if (!consent) return
      if (oldSelection!==selected || input.value!==message || provider!==request.client || live())
        throw new Error('对话或草稿已变化，请重新确认')
      Object.assign(request,consent)
    }
    const response=await command(request)
    uploads.clear(oldDraft,request.attachments)
    if (drafts.getItem(oldDraft)===message) drafts.removeItem(oldDraft)
    if (oldSelection===selected) {
      if (oldDraft===draftId() && message===input.value) input.value=''
      if(b)queueChoice=''
      if (!selected) { selected=response.thread; saved('thread',selected) }
      if (b) toast(response.status==='sending'?'正在即时送达':'补话已排队')
      await refresh(true,true)
    }
  } catch(e){toast(e.message)}
  finally { pending=false; renderComposer(); if (!touch.matches) input.focus() }
}

function showModal(kind,title,html) {
  modal=kind
  $('modal').dataset.kind=kind
  $('dialog-error').textContent=''
  $('modal').querySelector('h2').textContent=title
  $('dialog-content').innerHTML=html
  if (!$('modal').open) $('modal').showModal()
}
function closeDrawer(){
  drawer=null
  $('drawer').hidden=true
  $('drawer-content').replaceChildren()
}
function side(title,html,options) {
  drawer=options
  $('drawer-title').textContent=title
  $('drawer-content').innerHTML=html
  $('drawer-content').scrollTop=0
  $('drawer').hidden=false
}
function entryHtml(e,progress=[]) {
  if(e.kind==='progress') return `<div class="progress-item"><div class="tiny">#${e.id}　${time(e.created)}　${e.meta.phase==='partial_answer'?'阶段答复':'工作进度'}</div><pre>${esc(e.output)}</pre></div>`
  const label=({manager:'任务判断',decide:'管家决定',chat:'独立问答',read:'只读研究',write:'副本开发',review:'只读审查',gate:'AI 审批',close:'收尾',inspect:'补充资料',supplement:'补话'})[e.meta.stage] || e.actor
  const header=e.kind==='turn'?label + ' · ' + (e.meta.model || client(e.meta.client).name) + ' · ' + fmt(e.meta.tokens) + ' Token · ' + elapsed(e.meta.ms) : e.kind==='note'?'用户补充':'用户请求'
  return `<section class="source"><div class="tiny">#${e.id}　${time(e.created)}　${esc(header)}</div>
    ${e.kind==='user'?attachmentCards(e.meta.attachments,e.batch):''}
    ${e.meta.attachmentRecord?'<p class="tiny">本轮附件见用户原文 #'+esc(e.meta.attachmentRecord)+'</p>':''}
    ${progress.length?`<details class="progress-log"><summary>工作进度 · ${progress.length} 条</summary>${progress.map(p=>entryHtml(p)).join('')}</details>`:''}
    ${e.meta.compactions?`<p class="tiny">Codex 自动压缩上下文 ${e.meta.compactions} 次</p>`:''}
    ${e.kind==='turn'?`${e.meta.superseded ? '<p class="warning">仅保留原文，收尾结论已更正</p>':''}${readReply(e)}
      <details><summary>发给客户端的材料</summary><pre>${esc(e.input)}</pre></details>
      <details><summary>会话与用量</summary><pre>${esc(JSON.stringify(e.meta,null,2))}</pre></details>`:`<pre>${esc(e.input)}</pre>`}</section>`
}
function timingView(t) {
  return `<section class="activity-time">
    <b>并行工作</b>
    <p class="tiny">助手合计 ${elapsed(t.total)}　·　首项开始至末项结束 ${elapsed(t.span)}</p>
    ${t.rows.map(r=>`<div class="interval"><span title="${esc(r.role)}">${esc(r.role)}</span><div>
      <i style="left:${r.left}%;width:${r.width}%"></i></div><small>${elapsed(r.duration)}</small></div>`).join('')}
    <p class="tiny">同时运行抵消了 ${elapsed(t.overlap)} 的累计时长。按各助手最后一次已完成的任务计，包含客户端启动。</p>
  </section>`
}
async function updateRole() {
  const panel=drawer,b=batch(panel.batch)
  if (!b) return
  if(panel.op==='usage') {
    const timeEnd=b.end || Date.now()
    const timing=schedule(b.roles.slice(1).filter(r=>r.kind!=='gate'))
    const rows=b.roles.map(r => `<button class="table-row" data-op="role" data-batch="${b.id}" data-actor="${r.id}">
      <span>${esc(r.role)}<small>${esc(r.model || client(r.client).name)}</small></span><span>${r.calls}</span><span>${tokenLabel(r,r.responding,true)}</span><span>${elapsed(r.ms)}</span></button>`).join('')
    const waiting=b.ready?elapsed(Math.max(0,(b.decision?.time || timeEnd)-b.ready)):null
    $('drawer-content').innerHTML=`<p class="tiny">${time(b.time)}　·　总经过 ${elapsed(timeEnd-b.time)}${waiting?'　·　等审批 '+waiting:''}</p>
      <div class="table-row tiny"><span>角色</span><span>请求</span><span>Token</span><span>响应</span></div>
      ${rows}<div class="table-row"><b>合计</b><span>${b.metrics.calls}</span><span>${tokenLabel(b.metrics,!b.terminal,true)}</span><span>${elapsed(b.metrics.ms)}</span></div>
      ${b.metrics.reportedCalls?'<p class="tiny">已有 '+b.metrics.reportedCalls+' / '+b.metrics.calls+' 次请求回报用量。≥ 表示仅统计已回报部分。</p>':''}
      <p class="tiny">输入 ${fmt(b.metrics.input)} · 输出 ${fmt(b.metrics.output)} · 缓存读取 ${fmt(b.metrics.cached)} Token。响应耗时为各角色等待客户端的时间，并行时与总经过不同。</p>
      ${timing?.overlap ? timingView(timing) : ''}
      ${button('evidence','查看执行证据','archive','data-batch="'+b.id+'"','outline')}`
    return
  }
  const r=b.roles.find(x=>x.id===panel.actor)
  if (!r) return
  const controls=r.kind!=='gate' && live()?.id===b.id && ['waiting','running'].includes(r.status)
  const actions=controls ? `<div class="line-bar">
    ${button('target','补充指令','chat','data-batch="'+b.id+'" data-actor="'+r.id+'" data-attempt="'+r.attempt+'"','primary')}
    ${button('stop','停止这项工作','stop','data-batch="'+b.id+'" data-actor="'+r.id+'" data-attempt="'+r.attempt+'"','danger')}</div>` : ''
  const type=({write:'隔离副本开发',review:'指定版本只读审查',gate:'独立审批',read:'只读任务'})[r.kind]
  const info=`<div class="tiny">${esc(r.model || client(r.client).name)} · ${tokenLabel(r,r.responding)} · ${elapsed(r.ms)}</div>
    <div class="tiny">${r.effort?'思考 '+esc(r.effort)+' · ':''}输入 ${fmt(r.input)} · 输出 ${fmt(r.output)} · 缓存 ${fmt(r.cached)} Token</div>
    ${r.contextWindow || r.compactions ? '<div class="tiny">'+[r.contextWindow?'最近一次上下文窗口 '+fmt(r.contextWindow)+' Token':'',r.compactions?'自动压缩 '+r.compactions+' 次':''].filter(Boolean).join(' · ')+'</div>':''}
    ${r.retired?'<p class="tiny">管家未采用此分支，保留原文和用量。</p>':''}
    ${r.brief ? '<p>'+esc(r.brief)+'</p>':''}
    ${type ? `<div class="tiny">${type}　·　${esc(r.id)}　·　${r.attempt ? '第 '+r.attempt+' 轮':'尚未开始'}　${status(r.status)}</div>`:''}
    ${r.inputRevision ? '<div class="tiny">输入版本　'+esc(r.inputRevision.slice(0,16))+'</div>':''}
    ${r.depends?.length?'<div class="tiny">前置工作　'+esc(r.depends.map(id=>b.roles.find(x=>x.id===id)?.role || id).join('、'))+'</div>':''}
    ${r.receipt && r.status==='done' ? '<div class="result copy rendered">'+rich(r.receipt)+'</div>':''}${actions}
    <div class="line-bar">${button('usage','本轮用量','clock','data-batch="'+b.id+'"')}${button('evidence','执行证据','archive','data-batch="'+b.id+'"')}
    ${!replay && current()?.path && view.archive?button('archives',isWin?'本机档案':'访达档案','folder','data-batch="'+b.id+'" data-actor="'+esc(r.id)+'"'):''}</div>`
  $('role-info').innerHTML=info
  const stamp=panel.update=(panel.update||0)+1
  const records=await api('entries',{ thread:selected,batch:b.id,actor:r.id })
  if (panel!==drawer || panel.update!==stamp) return
  const expanded=[...$('role-records').querySelectorAll('details')].map(e=>e.open)
  $('role-records').innerHTML=groupProgress(records).map(({row,progress})=>entryHtml(row,progress)).join('') || '<p>等待分配任务…</p>'
  $('role-records').querySelectorAll('details').forEach((el,i)=>{el.open=expanded[i] || false})
}
function folderDialog() {
  showModal('folder','打开本机项目',`<p>选择文件夹后即可进入它的长期管家。正式写入前会展示具体差异，等待你批准。</p>
    ${button('pick',isWin?'选择项目文件夹':'在访达中选择文件夹','folder','','outline wide')}
    <label for="path">或粘贴文件夹路径</label>
    <input id="path" placeholder="${isWin?'D:\\Projects\\我的项目':'~/Documents/我的项目'}" autocomplete="off" spellcheck="false">
    <div class="line-bar">${button('practice','离线试用','play')}${button('path','打开项目','right','','primary')}</div>`)
}
async function openProject(path,practice=false) {
  const result=await command(practice ? { op:'practice',client:'local' } : { op:'open',path,client:provider })
  await select(result.thread)
}
function settings() {
  const t=current()
  const enable=live()||view.summaryJob||view.toolRunning?'disabled':''
  const options=view.clients.filter(c=>c.live && c.available).map(c=>`<label class="checkbox"><input name="cooperate" type="checkbox" value="${c.id}" ${t.collaborators.includes(c.id)?'checked':''} ${enable}>${esc(c.name)}</label>`).join('')
  showModal('settings','项目权限',`<p class="path">${esc(t.path)}</p>
    <label for="permission">工程文件</label><select id="permission" ${enable}><option value="read">只读访问</option><option value="confirm" ${t.permission==='confirm' && t.approvalMode!=='ai'?'selected':''}>每次写入前由我确认</option><option value="ai" ${t.approvalMode==='ai'?'selected':''}>AI 自动审批小型改动</option></select>
    <p class="tiny">AI 审批会用管家同一订阅另开独立会话核对本轮需求与改动，产生额外用量。通过后直接写入项目。删除、敏感文件、带附件的请求及审批存疑时仍需你确认。</p>
    <label class="checkbox project-consent"><input type="checkbox" id="project-tools-permission" ${t.projectTools?'checked':''} ${enable}>允许管家主动运行离线工程工具</label>
    <p class="tiny">可在隔离副本中执行工程测试与构建脚本、检查网页和 C#、查看 Git 状态。仅对可信工程开启，联网安装须单独确认。</p>
    <p class="tiny">${esc(view.executor?.detail??'')}</p>
    <label>还允许这些客户端参与协作</label>
    <p class="tiny">默认只使用下方所选客户端。勾选后，管家可将必要的工程材料交给其他客户端，使用各自订阅。离线演练始终只在本机进行。</p>
    <div class="checks">${options}</div><div class="line-bar">${enable ? '任务结束后可调整权限' : button('save','保存设置','check','','primary')}</div>`)
}
async function changes(b, path='') {
  const origin=selected
  const files=await api('changes',{ thread:selected,batch:b.id,revision:b.proposal.revision })
  if (origin!==selected || batch(b.id)?.proposal?.revision!==b.proposal.revision) return
  const props=`data-batch="${b.id}" data-rev="${b.proposal.revision}"`
  if (path) {
    const item=files.find(f=>f.name===path)
    preview(item.name,item.text,files)
    return
  }
  const diffs=files.map(f=>{
    const lines=f.diff.replace(/\n$/,'').split('\n')
    const body=lines[0]?.startsWith('--- ') && lines[1]?.startsWith('+++ ') ? lines.slice(2) : lines
    const added=body.filter(l=>l.startsWith('+')).length
    const removed=body.filter(l=>l.startsWith('-')).length
    const check=b.proposal.checks.find(c=>c.name===f.name)
    return `<details class="diff" open><summary>${f.kind==='dir'?'新建目录':!f.hash?'删除':f.before?'修改':'新增'} · ${esc(f.name)}
      <span class="change-count"><span>+${added}</span> <span>−${removed}</span></span></summary>
      ${check?`<p class="tiny">${check.integrityOnly?'版本已核对':check.ok?'已检查':'检查未通过'} · ${esc(check.detail)}${check.via?' · '+esc(check.via):''}</p>`:''}
      <pre>${body.map(line=>`<span class="${line.startsWith('+')?'added':line.startsWith('-')?'removed':line.startsWith('@@')?'hunk':''}">${esc(line)}\n</span>`).join('')}</pre></details>`
  }).join('')
  const controls = b.state==='approval' ? `<div class="actions">
    ${button('reject','拒绝','',props,'danger')}${button('approve',files.some(f=>!f.hash)?'批准变更（含删除）':'批准写入','check',props,'primary')}</div>` : ''
  side('文件变更',`<p class="path">${esc(replay ? '春潮 · 独立样例工程' : current().path)}</p><p class="tiny">v${b.proposal.number}　·　${b.proposal.revision.slice(0,16)}　·　${files.length} 个文件</p>
    ${b.orchestration?.observed?.length?'<p class="tiny">另已检查原文件 · '+b.orchestration.observed.map(esc).join('、')+'</p>':''}
    ${diffs}${controls}`,{op:'diff',batch:b.id})
}
function preview(name,text,files=[],interactive=false) {
  const ready=interactive?interactiveDocument(name,text,files):null
  const canLive=!replay && current()?.path && /\.html?$/i.test(name)
  const info=!ready?'静态预览（已禁用脚本与按钮）。如需点击交互或运行 JS，请点上方「打开可交互窗口」。':ready.pages.length?
    '同版 '+ready.pages.length+' 页 · '+ready.controls+' 个控件 · '+(ready.links+ready.fragments)+' 处内部链接'+
      (ready.skipped?' · '+ready.skipped+' 处未开放':'')+'。仅支持纯 HTML 切换，JS 按钮请点「打开可交互窗口」。':'本版本无法生成安全的交互预览'
  side(name,`<div class="preview-controls">${canLive?button('live-preview','打开可交互窗口（支持按钮与 JS）','external','data-path="'+esc(name)+'"','primary'):''}${button('preview-static','静态','',`aria-pressed="${!interactive}"`)}
    ${button('preview-interactive','纯 HTML 切换','',`aria-pressed="${interactive}"`)}</div>
    <div class="tiny">${esc(info)}</div><iframe class="page-preview" title="网页预览" sandbox="" referrerpolicy="no-referrer"></iframe>`,
    {op:'preview',name,text,files})
  $('drawer-content').querySelector('iframe').srcdoc=ready?.html??previewDocument(name,text,files)
}
async function files(dir='') {
  const entries=await api('list',{thread:selected,dir})
  const lines=entries.map(e=>button(e.folder?'files':'file',e.name.split('/').at(-1),e.folder?'folder':'file','data-path="'+esc(e.name)+'"','tree')).join('')
  const parent=dir.split('/').slice(0,-1).join('/')
  side('工程文件', `<div class="line-bar">${dir?button('files','上一级','up','data-path="'+esc(parent)+'"'):''}${button('reveal',isWin?'在资源管理器中显示':'在访达中显示','external')}</div>
    <p class="path">${esc(dir || current().path)}</p>${lines || '<p>暂时没有可查看的文本文件。</p>'}`,{op:'files'})
}
function modelMenu(open) {
  $('choices').hidden=!open
  $('current').setAttribute('aria-expanded',String(open))
}
async function act(el) {
  const { op,id,actor,path,rev }=el.dataset
  const b=batch(el.dataset.batch)
  if (op!=='models') modelMenu(false)
  if (!replay) {
    if (op.startsWith('project-')) return engineering.act(el)
    if (op.startsWith('handoff-')) return handoffs.act(el)
    if (op==='subscriptions' || op.startsWith('subscription-')) return accounts.act(el)
    if (op.startsWith('client-')) return picker.act(el)
    if (op.startsWith('memory-')) return memories.act(el)
    if (op.startsWith('output-')) return outputs.act(el)
    if (op==='outputs') return outputs.open()
    if (op==='global-search') return historySearch.open()
    if (op.startsWith('global-')) return historySearch.act(el)
    if (op==='archives' || op.startsWith('archive-')) return showArchive(el)
  }
  switch(op) {
    case 'jump':
      document.body.classList.remove('expanded')
      closeDrawer()
      $('batch-'+b.id).scrollIntoView({block:'start'})
      return
    case 'sidebar':
      if (small.matches) document.body.classList.toggle('expanded')
      else saved('compact',document.body.classList.toggle('compact')?'yes':'no')
      return
    case 'new': return select('')
    case 'open': return folderDialog()
    case 'pick': {
      const pick=await api('pick')
      if (pick.path && $('modal').open) await openProject(pick.path)
      return
    }
    case 'path': return openProject($('path').value)
    case 'practice': return openProject('',true)
    case 'select': return select(id)
    case 'models': modelMenu($('choices').hidden);return
    case 'model':
      provider=id
      if (!current()) saved('preferred',id)
      render()
      input.focus()
      return
    case 'suggest': input.value=el.textContent.trim(); input.dispatchEvent(new Event('input'));input.focus();return
    case 'send': return send()
    case 'note-now':
    case 'note-later':
      queueChoice=op==='note-later'?queueKey(live()):''
      renderComposer()
      input.focus()
      return
    case 'edit-note':
    case 'save-note':
    case 'withdraw-note':
    case 'steer-note': {
      const n=b?.notes.find(x=>x.id===Number(id)&&x.actor===actor)
      if(!n || n.status!=='queued' || b.id!==live()?.id)throw new Error('这条补话已送出或任务已变化，未执行操作')
      if(op==='edit-note'){
        const value=n.characters?(await api('record',{thread:selected,id:n.id})).input:n.text
        if(live()?.id!==b.id)throw new Error('任务已变化')
        showModal('edit-note','修改排队中的补话','<textarea id="edit-supplement" aria-label="补话内容"></textarea>'+
          '<p class="tiny">保存后保留排队位置。若原消息已经送出，修改不会再次发给模型。</p><div class="line-bar">'+
          button('dismiss','取消')+button('save-note','保存修改','check','data-id="'+id+'" data-batch="'+b.id+'" data-actor="'+esc(actor)+'" data-attempt="'+el.dataset.attempt+'"','primary')+'</div>')
        $('edit-supplement').value=value
        $('edit-supplement').focus()
        return
      }
      await command({op:op==='save-note'?'edit-note':op,thread:selected,batch:b.id,actor,note:n.id,attempt:Number(el.dataset.attempt),
        ...(op==='save-note'?{text:$('edit-supplement').value}:{})})
      if(op==='save-note')$('modal').close()
      return refresh(true)
    }
    case 'copy-answer': {
      if (!b?.answer) return
      await navigator.clipboard.writeText(b.answer)
      toast('已复制完整答复')
      return
    }
    case 'copy-code': {
      const code=el.closest('.md-code').querySelector('pre code').textContent
      await navigator.clipboard.writeText(code)
      toast('代码已复制')
      return
    }
    case 'dismiss': $('modal').close();return
    case 'close': closeDrawer();return
    case 'target':
      if (!b || live()?.id!==b.id || liveFor(actor)?.attempt!==Number(el.dataset.attempt)) throw new Error('这次工作已经结束')
      setTarget(actor)
      if (small.matches)closeDrawer()
      return
    case 'untarget': setTarget('manager');return
    case 'role':
    case 'usage':
      side(op==='role'?b.roles.find(r=>r.id===actor).role:'本轮用量', '<div id="role-info"></div><div id="role-records"></div>',{op,batch:b.id,actor})
      return updateRole()
    case 'evidence': {
      const thread=selected
      const events=await api('evidence',{thread,batch:b.id})
      if (thread!==selected) return
      const problem=events.findLast(e=>e.kind==='memory-skipped')?.data?.reason
      const note=problem?`<p class="warning">本轮没有更新记忆。原文和已完成的工作仍保留。</p><p>${esc(problem)}</p>`:''
      side('执行证据',note+events.map(e=>`<details><summary>#${e.seq}　${esc(e.kind)}</summary><pre>${esc(JSON.stringify(e.data,null,2))}</pre></details>`).join(''),{op})
      return
    }
    case 'stop': {
      const currentBatch=live()
      if (!currentBatch || (actor && currentBatch.id !== b?.id)) return
      await command({op,thread:selected,batch:currentBatch.id,actor:actor || 'manager',
        attempt:actor ? Number(el.dataset.attempt) : undefined})
      return refresh(true)
    }
    case 'older':return earlier()
    case 'bottom':end();return
    case 'diff': return changes(b)
    case 'preview-static':
    case 'preview-interactive':
      if (drawer?.op==='preview') preview(drawer.name,drawer.text,drawer.files,op==='preview-interactive')
      return
    case 'preview':return changes(b,path)
    case 'approve':
    case 'reject':
    case 'finish':
    case 'summarize':
    case 'retry-memory':
    case 'retry-resume':
    case 'reconcile': {
      if (op==='approve' && (!rev || b.proposal.revision!==rev)) throw new Error('版本已改变，请重新查看')
      await command({op,thread:selected,batch:b.id,revision:rev || b.proposal?.revision,client:op==='finish'?id:undefined,
        ...(op==='retry-memory'?{answer:b.retryMemory,version:view.memoryVersion}:{})})
      closeDrawer()
      return refresh(true,true)
    }
    case 'live-preview': {
      const res=await api('live-preview',{thread:selected,path})
      if (!res.desktop && res.url) window.open(res.url,'_blank','noopener')
      else toast('已在独立可交互窗口打开 '+path)
      return
    }
    case 'renew-session':
      await command({op:'renew-session',thread:selected})
      await refresh(true)
      toast('已标记重开上下文，下一条消息将使用全新会话以节省 Token')
      return
    case 'reveal':return api('reveal',{ thread:selected,path })
    case 'files':return files(path)
    case 'file': {
      const f=await api('file',{thread:selected,path})
      const parent=path.split('/').slice(0,-1).join('/')
      side(path, `<div class="line-bar">${button('files','上一级','up','data-path="'+esc(parent)+'"')}${button('reveal','定位','external','data-path="'+esc(path)+'"')}
        ${/\.html?$/i.test(path)?button('live-preview','运行网页','play','data-path="'+esc(path)+'"','primary')+button('show-page','静态预览','code','data-path="'+esc(path)+'"'):''}</div><pre>${esc(f.text)}</pre>`,{op})
      return
    }
    case 'show-page': return preview(path,(await api('file',{thread:selected,path})).text)
    case 'memory':
      if (!replay) return memories.open()
      side('项目记忆',`<p class="tiny">管家任期 ${current().epoch} · ${current().manager.slice(0,8)}</p>` +
        (view.memory.toReversed().map(m=>`<section class="source"><div class="tiny">${time(m.time)}</div><p>${esc(m.text)}</p>${button('record','查看原文','external','data-id="'+m.cursor+'"')}</section>`).join('') || '<p>暂无需要长期保留的变更。</p>'),{op})
      return
    case 'settings':settings();return
    case 'save':
      await command({op:'permission',thread:selected,permission:$('permission').value==='read'?'read':'confirm',
        approvalMode:$('permission').value==='ai'?'ai':'manual',projectTools:$('project-tools-permission')?.checked??false,
        collaborators:[...document.querySelectorAll('input[name=cooperate]:checked')].map(x=>x.value)})
      $('modal').close()
      return refresh(true)
    case 'search':
      side('搜索本对话原文','<div class="query"><input id="query" placeholder="关键词" maxlength="256"><button data-op="find">搜索</button></div><div id="results"></div>',{op})
      $('query').focus()
      return
    case 'find': {
      const results=await api('search',{thread:selected,query:$('query').value})
      $('results').innerHTML=results.map(e=>`<button class="hit" data-op="record" data-id="${e.id}"><small>#${e.id}　${time(e.created)} · ${esc(e.actor)}</small><span>${esc(e.snippet)}</span></button>`).join('') || '<p>未找到匹配内容。</p>'
      return
    }
    case 'record':return side('原文 #'+id,entryHtml(await api('record',{thread:selected,id:Number(id)})),{op})
    case 'help':
      return showModal('help','使用 UniAI',`<p>打开项目即可进入它的长期管家。新对话不会读取工程，首次发送受理后才保留。</p>
      <p>${esc(view.executor?.detail??'')}</p>
      <p>${view.clients.some(c=>c.live&&c.available)?'只有通过隔离核验的订阅客户端可以发送。':'当前使用离线演练。在「订阅登录」中连接账号后，可从输入框下方选择真实管家。'}</p>
      <p>同客户端会沿用原生会话。切换时预览将要交接的内容，确认后才发送。回到原客户端时，若记录连续，只补发离开后的问答。</p>
      <p>离线试用会单独创建练习目录。可以先做网页，再发送“把标题改为「晚风」”。每次都可以先看差异，再决定是否写入。</p>
      <p>在「访达档案」按项目和本地日期查看原文、助手回执及项目记忆。正式成果保存在所选工程，点击「产出」可查历次交付。</p>
      <p>⌘ K 或 Ctrl K 搜索全部对话。用回形针添加图片或文本，也可以拖放、粘贴。补话只支持文字，已排队的内容可在送出前修改或撤回。</p>
      <p>项目右上角的终端图标打开工程工具。可在「项目权限」启用 AI 自动审批，或允许管家在副本中运行工程脚本。</p>
      <p>对话和任务保存在本机。关闭浏览器不会取消任务。</p>${button('practice','新建离线练习','play','','outline')}`)
  }
}
document.addEventListener('click',async e=>{
  const el=e.target.closest('button[data-op]')
  if(!e.target.closest('.model'))modelMenu(false)
  if (!el || el.dataset.busy) return
  el.dataset.busy='yes'
  try {await act(el)}catch(error){toast(error.message)}finally{delete el.dataset.busy}
})
$('target').addEventListener('change',e=>{
  if(e.target.id!=='note-actor')return
  const r=liveFor(e.target.value)
  if(!r || pinned?.stale || pending){renderComposer();return}
  setTarget(r.id)
})
input.oninput=()=>{drafts.setItem(draftId(),input.value);resize()}
document.addEventListener('keydown',e=>{
  if (e.isComposing || e.keyCode===229) return
  if (!replay && (e.ctrlKey || e.metaKey) && !e.altKey && e.key?.toLowerCase()==='k') {
    e.preventDefault()
    if (!$('modal').open || $('modal').dataset.kind==='global-search') historySearch.open()
    return
  }
  if(e.key==='Escape') {if(!$('modal').open){modelMenu(false);closeDrawer();document.body.classList.remove('expanded')} return}
  if (e.key==='Enter' && !e.shiftKey) {
    if (e.target===input && (!touch.matches || e.metaKey || e.ctrlKey)) {e.preventDefault();send(!touch.matches && (e.metaKey||e.ctrlKey))}
    if (e.target.id==='path')document.querySelector('[data-op=path]').click()
    if (e.target.id==='query')document.querySelector('[data-op=find]').click()
  }
  if (!replay && (e.ctrlKey || e.metaKey) && e.key==='n') {e.preventDefault();select('')}
})
$('scroll').onscroll=()=>$('bottom').hidden=nearEnd()
await refresh(true,true)
if (!replay) startLive({workspace,cursor:()=>cursor,refresh,active:()=>!!(live()||view.summaryJob||view.toolRunning),pending:pendingKey,
  recover:async()=>{try {await recoverCommand()}catch(e){if (!e.uncertain)toast(e.message)}}})
