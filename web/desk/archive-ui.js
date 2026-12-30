import {button,esc} from './ui.js'

const names={root:'所有项目档案',project:'项目档案',conversation:'当天对话',assistant:'助手原文与回执'}
export function createArchives({api,side,current,getDrawer,toast}) {
  async function show(args) {
    document.body.classList.remove('expanded')
    const owner=current()
    const panel={op:'archive',args}
    side('访达档案','<p class="tiny">正在核对本机档案…</p>',panel)
    let info
    try { info=await api('archive-location',args) }
    catch (e) {
      if (getDrawer()===panel) side('访达档案',`<p class="warning">${esc(e.message)}</p>
        ${args.thread?button('archive-root','查看档案根目录','folder','','outline'):''}`,panel)
      return
    }
    if (getDrawer()!==panel) return
    panel.info=info
    if (info.day) args.day=info.day
    const tabs=(info.days?.length>1?'<div class="line-bar">'+info.days.map(day=>
      button('archive-date',day,'clock','data-day="'+esc(day)+'"',info.day===day?'outline':'')).join('')+'</div>':'')
    const up=args.batch?button('archive-project','项目档案','book'):''
    const root=args.thread?button('archive-root','所有项目','folder'):''
    const delivery=info.delivery
    const changes=delivery?.changes.map(f=>`<div class="line-bar">
      <span>${esc(f.name)} <small>${f.action==='deleted'?'已删除':f.action==='mkdir'?'空目录':esc(f.hash.slice(0,12))}</small></span>
      ${f.hash || f.action==='mkdir'?button('reveal','定位当前文件','external','data-path="'+esc(f.name)+'"'):''}
    </div>`).join('')
    const project=args.thread&&owner?.id===args.thread?`<section class="source">
      <b>工作成果</b><p class="path">${esc(owner.path)}</p>
      ${changes?'<p class="tiny">当时已核验 · '+esc(delivery.revision.slice(0,12))+'　当前文件可能已有更新。</p>'+changes:
        '<p class="tiny">仅在批准、写入并核验后交付。历史记录保留当时的版本与相对路径。</p>'}
      <div class="line-bar">${button('reveal','在访达定位工程','external')}${button('outputs','查看已核验产出','archive')}</div>
    </section>`:''
    side('访达档案',`<b>${names[info.level]}</b>${tabs}
      <p class="path">${esc(info.path)}</p>
      ${info.problem?'<p class="warning">'+esc(info.problem)+'</p>':''}
      <div class="line-bar">${button('archive-open','在访达打开','external','','primary')}${button('archive-copy','复制路径','copy')}</div>
      <div class="line-bar">${up}${root}</div>
      <section class="source"><b>项目记忆与原文</b>
      <p class="tiny">每个项目共用一份《项目记忆.txt》。按本地日期进入对话，可查看管家原文和各助手的回执。</p>
      <p class="tiny">由本机记录自动生成。独立聊天、工程文件和隔离副本均保留在各自的位置。疑似敏感片段会隐藏。</p>
      </section>${project}`,panel)
  }

  return async function act(el) {
    const {op,batch,actor,day}=el.dataset
    const t=current(),panel=getDrawer()
    if (op==='archive-root') return show({})
    if (op==='archives' || op==='archive-project') {
      if (!t?.path) return show({})
      return show({thread:t.id,...(batch?{batch}:{}),...(actor?{actor}:{})})
    }
    if (panel?.op!=='archive' || !panel.info || panel.args.thread && panel.args.thread!==t?.id)
      throw new Error('请重新打开档案')
    if (op==='archive-date') return show({...panel.args,day})
    if (op==='archive-copy') {
      await navigator.clipboard.writeText(panel.info.path)
      return toast('已复制档案路径')
    }
    if (op==='archive-open') {
      await api('archive-open',panel.args)
      if (getDrawer()===panel) toast('已在访达打开档案')
    }
  }
}
