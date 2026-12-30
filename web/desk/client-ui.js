import {$,button,esc} from './ui.js'

// Choices live in this page until accepted by the official client. Never
// transfer one provider's model identifiers into another account or thread.
export function createClientPicker({api,showModal,current,provider,client,renderComposer}) {
  let selections=new Map(),state
  const key=()=>JSON.stringify([current()?.id??'',provider()])
  const choice=()=>selections.get(key())??{}
  const clear=()=>selections.delete(key())
  function modelLabel(info) {
    const picked=choice()
    const model=picked.model??(info?.client===provider()?info.model:undefined)
    const effort=picked.effort??(!picked.model && info?.client===provider()?info.effort:undefined)
    return [model,effort].filter(Boolean).join(' · ')||'模型与思考'
  }
  function levels() {
    const model=state.options.models.find(m=>m.id===$('model-list').value)
    const efforts=model?.efforts??[]
    const box=$('effort-list')
    $('effort-config').hidden=!efforts.length
    box.innerHTML='<option value="">沿用客户端设置</option>'+efforts.map(e=>`<option value="${esc(e.id)}">${esc(e.name)}</option>`).join('')
    const currentEffort=choice().effort??state.options.effort
    if (model?.id===(choice().model??state.options.model) && efforts.some(e=>e.id===currentEffort))
      box.value=currentEffort
  }
  async function open() {
    const id=provider()
    const source=client(id)
    const attempt=state={key:key()}
    const note='<p class="tiny">仅列出已连接客户端实际提供的选项。查询模型不会发送问题。</p>'
    showModal('client-options',source.name+' · 模型与思考',note+'<p id="model-wait">正在向官方客户端查询可用选项…</p>')
    const options=await api('client-options',{thread:current()?.id,client:id})
    if (state!==attempt || attempt.key!==key() || !$('modal').open || !$('model-wait')) return
    state.options=options
    const values=options.models.map(m=>`<option value="${esc(m.id)}">${esc(m.name)}${m.name!==m.id?' · '+esc(m.id):''}</option>`).join('')
    showModal('client-options',source.name+' · 模型与思考',
      `<p>${esc(options.detail)}</p>${note}
      ${values?`<label for="model-list">可用模型</label><select id="model-list"><option value="">沿用客户端设置</option>${values}</select>
        <div id="effort-config"><label for="effort-list">思考档位</label><select id="effort-list"></select></div>
        <p class="tiny">只显示官方客户端提供的选项。同客户端调整模型沿用原会话，助手默认由各自客户端选择。</p>`:
        '<p class="tiny">尚无可选择的模型。部分客户端只在首次对话后提供选项。</p>'}
      <div class="line-bar">${button('dismiss','关闭')}${button('client-clear','沿用客户端') }${values?button('client-save','使用所选项','check','','primary'):''}</div>`)
    if (values) {
      const list=$('model-list')
      list.value=choice().model??options.model??''
      list.onchange=levels
      levels()
    }
  }
  function act(el) {
    if (el.dataset.op==='client-options') return open()
    if (state?.key!==key()) throw new Error('客户端或对话已变化，请重新选择')
    if (el.dataset.op==='client-clear') clear()
    else {
      const model=$('model-list').value,effort=$('effort-list').value
      if (model) selections.set(key(),{model,...(effort?{effort}:{})})
      else clear()
    }
    $('modal').close()
    renderComposer()
  }
  return {choice,modelLabel,act,clear}
}
