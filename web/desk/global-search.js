import {$,button,esc,icon,labels} from './ui.js'

const day=value=>new Date(value).toLocaleDateString('zh-CN',{year:'numeric',month:'2-digit',day:'2-digit'})
const time=value=>new Date(value).toLocaleTimeString('zh-CN',{hour:'2-digit',minute:'2-digit',hour12:false})
const actor=item=>item.kind==='note'?(item.recipient?'补给'+item.recipient:'我的补话')+' · '+(labels[item.status]??'待核对'):
  item.role==='user'?'我':item.role==='manager'?'管家':(item.job||'助手')+(item.previous?' · 历史版本':'')
const option=(value,name)=>'<option value="'+esc(value)+'">'+esc(name)+'</option>'
function highlighted(text,spans) {
  let html='',end=0
  for(const [a,b] of spans) {
    if(b<=end)continue
    html+=esc(text.slice(end,a))+'<mark>'+esc(text.slice(Math.max(end,a),b))+'</mark>'
    end=b
  }
  return html+esc(text.slice(end))
}
function dateAgo(days) {
  const now=new Date()
  now.setDate(now.getDate()-days)
  return [now.getFullYear(),String(now.getMonth()+1).padStart(2,'0'),String(now.getDate()).padStart(2,'0')].join('-')
}
function row(item) {
  return '<button class="gs-item" data-op="global-detail" data-id="'+item.id+'">'+
    icon(item.project?'folder':'chat')+
    '<span class="gs-summary"><span class="gs-item-title"><strong>'+esc(item.title)+'</strong><span>'+
    esc(actor(item))+'</span><time>'+time(item.created)+'</time></span><span class="gs-snippet">'+
    highlighted(item.snippet,item.spans)+'</span></span></button>'
}
const header=item=>'<div class="gs-heading">'+esc(item.title)+'</div><div class="tiny">'+
  esc(actor(item))+' · '+day(item.created)+' '+time(item.created)+' · #'+item.id+'</div>'
const article=item=>'<section class="gs-record">'+header(item)+'<pre>'+highlighted(item.text,item.spans)+'</pre></section>'

export function createGlobalSearch({api,showModal,side,select,threads,current}) {
  let generation=0, timer, request, rows=[], next, detail, page=0, focusId
  const dialog=()=>$('modal')?.open && $('modal').dataset.kind==='global-search'
  const fresh=id=>generation===id && dialog()
  const byId=id=>rows.find(r=>String(r.id)===id)
  const ids=['gs-query','gs-thread','gs-role','gs-time','gs-from','gs-to']
  const filters=()=>{
    const [query,scope,role,date,start,end]=ids.map(id=>$(id).value)
    return {query,role,...(scope.startsWith('id:')?{thread:scope.slice(3)}:{scope}),
      ...(date==='range'?{since:start,until:end}:date==='all'?{}:{since:dateAgo(Number(date)-1),until:dateAgo(0)})}
  }

  function show(items,more=false) {
    const out=$('gs-results')
    let previous=more && rows.length?day(rows.at(-1).created):null
    let html=''
    for (const item of items) {
      const group=day(item.created)
      if(group!==previous)html+='<div class="gs-day">'+group+'</div>'
      previous=group
      html+=row(item)
    }
    if(more) {
      $('gs-more')?.remove()
      out.insertAdjacentHTML('beforeend',html)
      rows.push(...items)
    } else {
      rows=items
      out.innerHTML=html||'<div class="gs-empty">没找到匹配的消息。换个关键词或放宽筛选试试。</div>'
      out.scrollTop=0
    }
    if(next)out.insertAdjacentHTML('beforeend',button('global-more','更早的消息','clock','id="gs-more"','wide'))
    $('gs-count').textContent=(request.query.trim()?'找到 ':'已显示 ')+rows.length+' 条'+(next?'，可继续加载':'')
  }
  async function search(more=false) {
    clearTimeout(timer)
    const id=++generation
    if(!more)request=filters()
    $('dialog-error').textContent=''
    $('gs-count').textContent='正在搜索…'
    const out=$('gs-results')
    out.setAttribute('aria-busy','true')
    try {
      const result=await api('global-search',{...request,...(more?{before:next}:{})})
      if(!fresh(id))return
      next=result.next
      show(result.items,more)
    }catch(error) {
      if(!fresh(id))return
      $('dialog-error').textContent=error.message
      $('gs-count').textContent='搜索未完成'
      if(!more) {rows=[];next=null;out.replaceChildren()}
    }finally{
      if(fresh(id))out.removeAttribute('aria-busy')
    }
  }
  function change() {
    const id=++generation
    clearTimeout(timer)
    $('gs-count').textContent='正在搜索…'
    $('gs-results').setAttribute('aria-busy','true')
    timer=setTimeout(()=>{if(fresh(id))search()},170)
  }
  function back() {
    generation++
    detail=null
    $('gs-body').hidden=false
    $('gs-detail').hidden=true
    $('gs-detail').replaceChildren()
    $('dialog-error').textContent=''
    $('gs-results').scrollTop=page
    const target=$('gs-results').querySelector('[data-id="'+focusId+'"]')||$('gs-query')
    target.focus({preventScroll:true})
  }
  function keys(e) {
    if(e.isComposing || e.keyCode===229)return
    if(e.key==='Escape' && detail) {e.preventDefault();back();return}
    if(e.target.tagName==='SELECT' || e.target.type==='date' || detail)return
    const box=$('gs-results')
    if(e.key==='Enter' && e.target===$('gs-query')) {
      e.preventDefault()
      if(box.hasAttribute('aria-busy'))search()
      else box.querySelector('.gs-item')?.click()
    }
    if(!['ArrowUp','ArrowDown'].includes(e.key) || box.hasAttribute('aria-busy'))return
    const buttons=Array.from(box.querySelectorAll('button'))
    const index=buttons.indexOf(e.target)
    if(index===-1 && e.target!==$('gs-query'))return
    e.preventDefault()
    const cursor=Math.max(-1,Math.min(buttons.length-1,index+(e.key==='ArrowDown'?1:-1)))
    const target=buttons[cursor]||$('gs-query')
    target.focus()
  }
  function open() {
    if(dialog()) {
      if(detail)back()
      $('gs-query').select()
      return
    }
    // A new search is transient. No queries, snippets or article bodies are
    // saved to the workspace, browser storage or the conversation draft.
    generation++
    rows=[]
    next=detail=undefined
    clearTimeout(timer)
    const projects=threads().filter(t=>t.path).map(t=>option('id:'+t.id,t.title))
    document.body.classList.remove('expanded')
    showModal('global-search','搜索对话',
      '<div id="gs-shell"><div id="gs-body"><div class="gs-field">'+icon('search')+
      '<input type="search" id="gs-query" placeholder="搜索消息，可用空格分隔多个词" maxlength="256" autocomplete="off" aria-label="搜索消息">'+
      '<button data-op="global-reset" id="gs-reset">重置</button></div>'+
      '<div class="gs-filters"><select id="gs-thread" aria-label="对话范围">'+
      option('all','全部对话')+option('project','全部项目')+option('chat','独立对话')+
      (projects.length?'<optgroup label="选择项目">'+projects.join('')+'</optgroup>':'')+
      '</select><select id="gs-role" aria-label="角色">'+option('all','全部角色')+option('user','我')+
      option('note','仅补话')+option('manager','管家')+option('assistant','助手')+
      '</select><select id="gs-time" aria-label="时间">'+option('all','不限时间')+option(1,'今天')+
      option(7,'近 7 天')+option(30,'近 30 天')+option('range','自选日期')+'</select></div>'+
      '<div class="gs-dates" id="gs-dates" hidden><input type="date" id="gs-from" aria-label="开始日期">至'+
      '<input type="date" id="gs-to" aria-label="结束日期"></div>'+
      '<div id="gs-results" aria-label="搜索结果"></div><div class="gs-footer"><span role="status" id="gs-count"></span>'+
      '<span>↑ ↓ 选择　↵ 查看原文</span></div></div><div id="gs-detail" hidden></div></div>')
    const shell=$('gs-shell')
    shell.onkeydown=keys
    $('gs-query').oninput=e=>{if(!e.isComposing)change()}
    $('gs-query').oncompositionend=change
    for(const id of ids.slice(1))$(id).onchange=()=>{
      $('gs-dates').hidden=$('gs-time').value!=='range'
      search()
    }
    $('modal').addEventListener('close',()=>{
      if($('gs-shell') && shell!==$('gs-shell'))return
      generation++
      clearTimeout(timer)
      detail=request=next=undefined
      rows=[]
      shell.remove()
    },{once:true})
    $('gs-query').focus()
    return search()
  }

  async function act(el) {
    const {op,id}=el.dataset
    if(!dialog())return
    if (op==='global-reset') {
      for(const key of ids)$(key).value=['gs-role','gs-thread','gs-time'].includes(key)?'all':''
      $('gs-dates').hidden=true
      $('gs-query').focus()
      return search()
    }
    if(op==='global-back')return back()
    if(op==='global-thread' && detail) {
      const selected=detail
      await select(selected.thread)
      if(current()?.id!==selected.thread)return
      const anchor=$('batch-'+selected.batch)
      anchor?.scrollIntoView({block:'start'})
      if(!anchor || selected.job)side('原文 #'+selected.id,article(selected),{op:'global-passage'})
      return
    }
    if($('gs-results').hasAttribute('aria-busy'))return
    if(op==='global-more' && next)return search(true)
    if(op!=='global-detail')return
    const item=byId(id)
    if(!item)return
    const ticket=++generation
    const args={query:request.query,id:item.id,thread:item.thread,batch:item.batch,proof:item.proof}
    let record
    try {record=await api('global-record',args)}
    catch(error) {
      if(fresh(ticket))throw error
      return
    }
    if(!fresh(ticket))return
    if(record.id!==item.id || record.thread!==item.thread || record.batch!==item.batch)throw new Error('请重新搜索后再打开')
    focusId=item.id
    page=$('gs-results').scrollTop
    detail=record
    $('dialog-error').textContent=''
    $('gs-body').hidden=true
    $('gs-detail').hidden=false
    $('gs-detail').innerHTML='<div class="gs-actions">'+button('global-back','返回结果','up')+
      button('global-thread','打开所属对话','chat')+'</div>'+article(record)
    $('gs-detail').querySelector('button').focus()
    $('gs-detail').querySelector('mark')?.scrollIntoView({block:'center'})
  }
  return {open,act}
}
