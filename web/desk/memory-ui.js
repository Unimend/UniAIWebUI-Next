import {$,button,esc,time} from './ui.js'

const names={rule:'规则',decision:'决定',fact:'事实'}
const origin={manager:'管家',user:'用户确认',legacy:'早期记录',kernel:'平台核验'}
const operation={add:'新增',replace:'更正',retire:'停用'}
const priority={rule:3,decision:2,fact:1}
export function createMemory({api,command,refresh,side,showModal,current,client,isBusy}) {
  let loaded
  function record(m) {
    const confirm=m.source==='manager' && m.kind==='fact'?button('memory-confirm','确认为决定','check','data-id="'+m.version+'"'):''
    const controls=m.active && !isBusy()?confirm+button('memory-replace','更正','','data-id="'+m.version+'"')+
      button('memory-retire','停用','','data-id="'+m.version+'"','danger'):''
    return `<section class="source memory-item">
      <small>V${m.version} · ${names[m.kind]} · ${m.curator==='manager'?'用户原话 · 管家整理':origin[m.source]}${m.client?' · '+esc(client(m.client).name):''}
      ${m.supersededBy?' · 已由 V'+m.supersededBy+' 取代':m.target?' · '+operation[m.action]+' V'+m.target:''}</small>
      <h3>${esc(m.topic)}</h3><p>${esc(m.text)}</p>
      <small>${time(m.time)}${m.revision?' · '+esc(m.revision.slice(0,12)):''}</small>
      <div class="line-bar">${m.cursor?button('record','原文 #'+m.cursor,'external','data-id="'+m.cursor+'"'):''}${m.basis?button('record','方案 #'+m.basis,'external','data-id="'+m.basis+'"'):''}${m.mergedInto?'<small>已归入 V'+m.mergedInto+'</small>':''}</div>
      ${controls?'<details class="memory-adjust"><summary>手动调整</summary><div class="line-bar">'+controls+'</div></details>':''}
    </section>`
  }
  async function open() {
    const t=current()
    const result=await api('memory',{thread:t.id})
    if (current()?.id!==t.id) return
    loaded={...result,thread:t.id}
    const edit=isBusy()?'':button('memory-add','添加约定','plus')
    const archive=$('archives').hidden?'':button('archives','访达档案','folder')
    side('项目记忆',`<p class="tiny">${esc(t.title)} · 管家任期 ${t.epoch} · V${result.version}</p>
      <div class="line-bar">${archive}${button('handoff-jobs','阶段摘要','book')}${edit}</div>
      <p class="tiny memory-note">直接在对话里说明决定、更正或撤销即可。管家按需查阅和整理记忆。每条保留版本和出处，停用后只出现在历史中。</p>
      <input type="search" id="memory-search" placeholder="查找主题、内容或版本" aria-label="查找项目记忆">
      <div id="memory-list"></div>`,{op:'memory'})
    const search=$('memory-search')
    const render=()=>{
      const term=search.value.trim().toLowerCase()
      const filtered=result.history.filter(m=>('V'+m.version+' '+names[m.kind]+' '+m.topic+' '+m.text).toLowerCase().includes(term))
      const active=filtered.filter(m=>m.active).sort((a,b)=>priority[b.kind]-priority[a.kind]||b.version-a.version)
      const past=filtered.filter(m=>!m.active).reverse()
      $('memory-list').innerHTML=(active.map(record).join('')||'<p class="empty-memory">暂无符合条件的有效记忆。</p>')+
        (past.length?`<details ${term?'open':''}><summary>版本历史 · ${past.length} 条</summary>${past.map(record).join('')}</details>`:'')
    }
    search.oninput=render
    render()
  }
  async function act(el) {
    const id=Number(el.dataset.id)
    if (!loaded || current()?.id!==loaded.thread) throw new Error('请重新打开当前项目的记忆')
    const row=loaded.history.find(m=>m.version===id)
    const confirming=el.dataset.op==='memory-confirm'
    const action=confirming?'replace':el.dataset.op.slice('memory-'.length)
    if (action==='save') {
      const {kind,opname}=el.dataset
      const args={op:'memory-edit',thread:loaded.thread,version:loaded.version,action:opname}
      if (row) args.target=id
      if (opname!=='retire') {
        args.kind=$('memory-kind').value
        args.topic=$('memory-topic').value.trim()
        args.text=$('memory-text').value.trim()
      }
      await command(args)
      $('modal').close()
      await refresh(true)
      return open()
    }
    if (action!=='add' && !row?.active) throw new Error('记忆已变化，请重新打开')
    const active=confirming?'decision':row?.kind??'decision'
    const labels=Object.entries(names).map(([kind,name])=>' <option value="'+kind+'" '+(kind===active?'selected':'')+'>'+name+'</option>').join('')
    const fields=action==='retire'?`<p>停用 V${id}「${esc(row.topic)}」后，旧版保留在历史中。管家再查记忆时会看到更新。已发给原生会话的内容无法撤回。</p>`:
      `<label for="memory-kind">类型</label><select id="memory-kind">${labels}</select>
      <label for="memory-topic">主题</label><input id="memory-topic" value="${esc(row?.topic)}" placeholder="如页面配色">
      <label for="memory-text">长期保留的约定</label><textarea id="memory-text" placeholder="如默认采用深色背景" rows="4">${esc(row?.text)}</textarea>
      <p class="tiny">只影响本项目。请勿写入凭据或其他隐私内容。</p>`
    showModal('memory-edit',confirming?'确认项目决定':operation[action]+'项目记忆',fields+
      '<div class="line-bar">'+button('dismiss','取消')+button('memory-save',action==='retire'?'确认停用':'保存并确认','check',
        'data-opname="'+action+'" '+(row?'data-id="'+id+'"':''),'primary')+'</div>')
  }
  return {open,act}
}
