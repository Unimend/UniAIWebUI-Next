import { $, button, esc, fmt } from './ui.js'

const action = {created:'新增',modified:'修改',deleted:'已删除',mkdir:'新建目录'}
const stamp = time => new Date(time).toLocaleString('zh-CN',{hour12:false})
const indexAttr = index => 'data-index="' + index + '"'
const source = ({thread,batch,revision,name}) => ({thread,batch,revision,name})

function download({name,revision,text}) {
  const link = document.createElement('a')
  const base = name.split('/').at(-1).replace(/[\\:*?"<>|]/g,'_').replace(/\.txt$/i,'')
  link.download = base.slice(0,60).toWellFormed() + '-' + revision.slice(0,12) + '.txt'
  link.href = URL.createObjectURL(new Blob([text],{type:'text/plain;charset=utf-8'}))
  try {
    document.body.append(link)
    link.click()
  } finally {
    link.remove()
    setTimeout(() => URL.revokeObjectURL(link.href),1000)
  }
}

function list(items) {
  const groups = new Map()
  for (const [index,item] of items.entries()) {
    if (!groups.has(item.batch)) groups.set(item.batch,{item,index,files:[]})
    const props = indexAttr(index)
    const controls = item.action === 'deleted' ? '' :
      item.action === 'mkdir' ? button('output-locate','定位当前目录','external',props) :
      button('output-view','查看','file',props) + button('output-locate','定位当前文件','external',props) + button('output-save','导出文本','down',props)
    groups.get(item.batch).files.push(`<p><b>${esc(item.name)}</b></p>
      ${item.snippet ? '<p class="tiny">' + esc(item.snippet) + '</p>' : ''}
      <div class="line-bar"><small>${action[item.action]}${controls && item.action !== 'mkdir' ? ' · ' + fmt(item.bytes) + ' B' : ''}</small>
        ${controls}</div>`)
  }
  return [...groups.values()].map(({item,index,files}) => `<section class="source">
    <strong>${esc(item.title)}</strong>
    <div class="tiny">${stamp(item.time)} · 已核验 · ${esc(item.revision.slice(0,12))}</div>
    ${files.join('')}
    <div class="line-bar">${button('output-thread','所属对话','chat',indexAttr(index))}</div>
  </section>`).join('') || '<p class="empty-memory">没有符合条件的已核验产出。</p>'
}

export function createOutputs({api,side,toast,select}) {
  let state, generation = 0, savedTop = 0
  const show = html => side('产出','<div id="output-panel">' + html + '</div>',{op:'outputs'})
  const controls = () => ({thread:$('output-thread').value,date:$('output-date').value,query:$('output-query').value})

  function render(top = 0) {
    const {filters,threads,items,unavailable,next} = state
    const options = threads.map(t => `<option value="${esc(t.id)}" ${filters.thread === t.id ? 'selected':''}>${esc(t.title)}</option>`)
    show(`<select id="output-thread" aria-label="按项目对话筛选"><option value="">全部项目对话</option>${options.join('')}</select>
      <div class="line-bar"><div class="query">
        <input id="output-date" type="date" aria-label="核验日期" title="核验日期" value="${esc(filters.date)}">
        ${button('output-clear','重置')}
      </div></div>
      <div class="line-bar"><div class="query">
        <input id="output-query" type="search" maxlength="256" aria-label="搜索产出" placeholder="项目、文件名或正文" value="${esc(filters.query)}">
        ${button('output-find','搜索','search','id="output-find"')}
      </div></div>
      <p class="tiny memory-note">按写后核验时间排列，每次交付保留独立版本。</p>
      ${unavailable ? '<p class="warning">有 ' + unavailable + ' 个批次的存档无法核验，已跳过。</p>' : ''}
      ${list(items)}
      ${next ? button('output-more','加载更早产出','clock','','wide') : ''}`)
    $('output-query').onkeydown = event => {
      if (event.key === 'Enter' && !event.isComposing) {
        event.preventDefault()
        $('output-find').click()
      }
    }
    $('output-thread').onchange = $('output-date').onchange = () => load(controls()).catch(e => toast(e.message))
    $('drawer-content').scrollTop = top
  }

  async function load(filters,more = false) {
    const panel = $('output-panel'), ticket = ++generation
    const top = more ? $('drawer-content').scrollTop : 0
    const result = await api('outputs',{...filters,...(more ? {before:state.next} : {})})
    if (ticket !== generation || panel !== $('output-panel')) return
    if (!Array.isArray(result.items) || result.items.some(item => item.status !== 'verified' || !Object.hasOwn(action,item.action)))
      throw new Error('产出列表中有未核验的记录，请刷新后重试')
    if (more) {
      result.items = [...state.items,...result.items]
      result.unavailable += state.unavailable
    }
    state = {...result,filters}
    render(top)
  }
  async function open(thread = '') {
    state = undefined
    show('<p class="tiny" role="status">正在核对交付存档…</p>')
    const panel = $('output-panel')
    try { await load({thread,date:'',query:''}) }
    catch (error) {
      if (panel === $('output-panel')) show('<p>' + esc(error.message) + '</p>' + button('output-clear','查看全部项目'))
    }
  }

  async function act(el) {
    const {op,index} = el.dataset
    if (op === 'output-find') return load(controls())
    if (op === 'output-clear') return open()
    if (op === 'output-more' && state?.next) return load(state.filters,true)
    if (op === 'output-back') return render(savedTop)
    const item = state?.items[Number(index)]
    if (!item || item.status !== 'verified') throw new Error('请重新查询产出')
    if (op === 'output-locate' && item.action !== 'deleted')
      return api('reveal',{thread:item.thread,path:item.name})
    if (op === 'output-thread') {
      await select(item.thread)
      $('batch-' + item.batch)?.scrollIntoView({block:'start'})
      return
    }
    if (!['output-view','output-save','output-copy'].includes(op) || item.action === 'deleted' || item.action === 'mkdir') return
    // Reopen exactly this revision on every export, even from a stale drawer.
    const panel = $('output-panel'), ticket = ++generation
    const file = await api('output-text',source(item))
    if (ticket !== generation || panel !== $('output-panel')) return
    if (file.status !== 'verified' || typeof file.text !== 'string' || file.hash !== item.hash ||
      Object.entries(source(item)).some(([key,value]) => file[key] !== value)) throw new Error('产出版本已变化，请重新查询')
    if (op === 'output-save') {
      download(file)
      return toast('已请求下载文本')
    }
    if (op === 'output-copy') {
      await navigator.clipboard.writeText(file.text)
      return toast('已复制这版正文')
    }
    savedTop = $('drawer-content').scrollTop
    show(`<div class="line-bar">${button('output-back','返回列表','up')}
      ${button('output-copy','复制','copy',indexAttr(index))}${button('output-save','导出文本','down',indexAttr(index))}</div>
      <section class="source"><strong>${esc(item.name)}</strong>
      <p class="tiny">${esc(item.title)} · ${stamp(item.time)} · 已核验</p>
      <small>版本 ${esc(item.revision)}</small>
      ${file.text ? '<pre>' + esc(file.text) + '</pre>' : '<p class="tiny">这是一个空文件。</p>'}</section>`)
  }
  return {open,act}
}
