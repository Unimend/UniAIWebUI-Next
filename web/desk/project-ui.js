import {$,esc,icon,button,elapsed,time,status} from '/ui.js'

const operations = {
  preview:['本机预览','在新窗口打开 · 10 分钟','play'],
  browser:['浏览器验收','检查桌面与手机画面','check'],
  test:['运行测试','npm test','terminal'],
  build:['构建项目','npm run build','box'],
  'git-status':['Git 状态','查看工作区','branch'],
  'git-diff':['变更统计','已暂存和未暂存','file'],
  dev:['开发服务','启动 Vite · 10 分钟','code'],
  install:['隔离安装','离线 · 仅限锁定依赖','down'],
  unity:['Unity C#','脚本编译检查','code']
}
const title = k => operations[k]?.[0] || '工程任务'
export const permissionLabel=t=>t?.permission==='read'?'只读访问':t?.approvalMode==='ai'?'AI 自动审批':'写入前由你确认'
function result(row,manual=false,open=false) {
  const state=row.state || (row.ok?'done':'failed')
  const label=title(row.tool)+(row.online?' · 联网':'')
  return '<details class="project-result"'+(open?' open':'')+' data-run="'+esc(row.id||'')+'"><summary>'+
    '<span>'+esc(label)+'</span><small>'+(manual?time(row.started)+' · ':'')+elapsed(row.ms)+'</small>'+status(state)+'</summary>'+
    (row.steps?.length?'<ol>'+row.steps.map(s=>'<li>点击「'+esc(s.click)+'」 → 出现「'+esc(s.expect)+'」</li>').join('')+'</ol>':'')+
    (row.output?'<pre>'+esc(row.output)+'</pre>':'<p class="tiny">暂无文本输出</p>')+
    (row.hash?'<small>结果校验 '+esc(row.hash.slice(0,12))+'</small>':'')+'</details>'
}

export function projectProgress(b) {
  const a=b.aiApproval
  let html=''
  if(b.tools?.length || b.activeTool){
    html='<section class="project-history">'+(b.tools??[]).map((row,i)=>result({...row,id:'tool-'+i})).join('')+
      (b.activeTool?'<div class="project-running">'+icon('terminal')+esc(title(b.activeTool.tool))+status('running')+'</div>':'')+'</section>'
  }
  if(a){
    const pass=a.status==='approved'
    const label=pass?'AI 已批准本次写入':b.state==='approval'?'请你核对后决定':'本次转为人工审批'
    html+='<div class="project-verdict '+(pass?'passed':'')+'">'+icon(pass?'check':'account')+
      '<div><b>'+label+'</b><div>'+esc(a.reason)+'</div></div></div>'
  }
  return html
}

function viewport(link) {
  if(!link || link.expiresAt<=Date.now() || !/^http:\/\/127\.0\.0\.1:\d{1,5}\/\?preview=[a-f0-9]{32}$/.test(link.url))return ''
  return '<section class="project-preview"><div><b>'+(link.dev?'Vite 服务已就绪':'预览已就绪')+'</b><p class="tiny">工程快照 · '+time(link.expiresAt)+' 到期</p></div>'+
    (link.desktop?button('project-show','打开','external','data-job="'+esc(link.id)+'"','primary'):
      '<a class="primary" href="'+esc(link.url)+'" target="_blank" rel="noopener noreferrer">'+icon('external')+'打开</a>')+
    button('project-close','关闭','','data-job="'+esc(link.id)+'"')+'</section>'
}

function panel(t,payload,locked) {
  const {jobs,preview}=payload
  const running=jobs.find(row=>row.state==='running')
  const disabled=(locked || running)?'disabled':''
  const cards=Object.entries(operations).map(([op,[name,hint,symbol]])=>
    '<button data-op="project-run" data-tool="'+op+'" '+disabled+'>'+icon(symbol)+'<span><b>'+name+'</b><small>'+hint+'</small></span></button>').join('')
  const recent=jobs.filter(row=>row.state!=='running')
  return '<div class="project-panel"><div class="project-title"><b>'+esc(t.title)+'</b>'+button('project-sync','刷新','clock')+'</div>'+
    '<p class="tiny">手动运行不会调用模型。脚本在隔离副本中执行，构建和依赖只在副本保留。Git 仅查看。</p>'+
    viewport(preview)+
    (running?'<div class="project-running">'+status('running')+esc(title(running.tool))+button('project-cancel','停止','stop','data-job="'+esc(running.id)+'"','danger')+'</div>':
      locked?'<p class="tiny">待项目任务结束后可以操作。</p>':'')+
    '<div class="project-grid">'+cards+'</div>'+
    '<div class="project-network">'+button('project-network','联网安装一次…','',disabled)+'<small>仅 npm 公共源</small></div>'+
    '<details class="project-help" data-run="help"><summary>运行范围与限制</summary>'+
    '<p>预览读取当前工程或构建后的静态文件。开发服务使用项目自带的 Vite 处理模块，只支持标准 vite 脚本。各自运行隔离快照，修改后要重新启动。浏览器验收使用 Edge WebView2 / WebKit，检查 1280 与 390 像素宽的渲染、溢出、脚本错误与坏图。首次运行可能需要几分钟。</p>'+
    '<p>安装使用 npm ci，关闭安装脚本。隔离依赖最多缓存 30 分钟，测试和构建可能执行工程脚本。只在信任的工程里运行。Unity 只检查支持的 C# 脚本，不会启动编辑器或打包游戏。</p>'+
    '<p>当前'+(t.projectTools?'允许':'未允许')+'管家主动运行离线工程工具，可在项目权限中调整。管家运行的结果会显示在相应对话中。</p></details>'+
    (recent.length?'<h3>最近操作</h3>'+recent.map((r,i)=>result(r,true,i===0 && r.ok===false)).join(''):'')+'</div>'
}

export function createProjectUI({api,command,current,side,showModal,getDrawer,busy,refresh,toast}) {
  let version=0, timer
  async function sync(){
    const drawer=getDrawer(),t=current()
    if(drawer?.op!=='project-tools'||!t?.path||t.id!==drawer.thread)return
    const n=++version
    clearTimeout(timer)
    let payload
    try{payload=await api('project-tools',{thread:t.id})}
    catch(e){if(n===version && drawer===getDrawer())toast(e.message);return}
    if(n!==version || drawer!==getDrawer() || current()?.id!==t.id)return
    const el=$('drawer-content')
    const html=panel(t,payload,busy())
    if(drawer.html!==html){
      const open=new Set([...el.querySelectorAll('details[open]')].map(d=>d.dataset.run))
      const offset=el.scrollTop
      el.innerHTML=html
      drawer.html=html
      for(const d of el.querySelectorAll('details'))d.open=open.has(d.dataset.run)
      el.scrollTop=offset
    }
    if(payload.preview?.expiresAt>Date.now())timer=setTimeout(sync,payload.preview.expiresAt-Date.now()+10)
  }
  async function act(el) {
    const {op,tool,job}=el.dataset
    const t=current()
    if(!t?.path)throw new Error('请先打开一个工程')
    if(op==='project-tools'){
      side('工程工具','<p class="tiny">正在读取工程操作…</p>',{op,thread:t.id})
      return sync()
    }
    if(getDrawer()?.thread!==t.id)throw new Error('请先重新打开工程工具')
    if(op==='project-sync')return sync()
    if(op==='project-show'){
      await api('open-preview',{thread:t.id,job})
      return
    }
    if(op==='project-network'){
      showModal('install','允许这一次联网安装？','<p class="path">'+esc(t.path)+'</p>'+
        '<p>向 npm 公共源请求锁文件中的依赖。这会向软件源透露包名和版本。禁用安装脚本，不改动原工程和日常 npm 配置。</p>'+
        '<p class="tiny">只授权本次操作。管家和 AI 审批均不能自动联网安装。</p><div class="line-bar">'+
        button('dismiss','取消')+button('project-once','仅这一次','','data-thread="'+esc(t.id)+'"','primary')+'</div>')
      return
    }
    let req
    if(op==='project-once' && el.dataset.thread===t.id)req={op:'project-run',tool:'install',online:true,grant:'npm-ci-once'}
    else if(op==='project-run')req={op,tool}
    else if(op==='project-cancel'||op==='project-close')req={op:op==='project-close'?'stop-preview':'cancel-tool',job}
    else throw new Error('操作过期，请重新打开工程工具')
    await command({...req,thread:t.id})
    if(op==='project-once' && $('modal').dataset.kind==='install')$('modal').close()
    if(current()?.id===t.id)await refresh(true)
    await sync()
  }
  return {sync,act}
}
