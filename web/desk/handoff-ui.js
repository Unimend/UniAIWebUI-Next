import { $, esc, button, fmt, elapsed, time } from './ui.js'

const modes={return:'接回原会话',renew:'重新交接',transfer:'交接到新客户端'}
const stateName={queued:'等待中',running:'正在整理',done:'已完成',failed:'失败',interrupted:'中断',stopped:'已停止'}
const resultName={accepted:'客户端已接收',unsent:'未发出',unknown:'送达待核对',reviewed:'已核对，未采用',replied:'收到回复，未采用',pending:'尚未确认'}
export const rangeText=list=>list?.map(r=>r.to===r.from?r.from:r.from+'–'+r.to).join('、')??''
const usage=u=>u.calls+' 次额外请求 · '+
  (u.unknownUsage===u.calls?'Token 未知':u.unknownUsage?'已知 '+fmt(u.knownTokens)+' Token，另有 '+u.unknownUsage+' 次未知':fmt(u.tokens)+' Token')+
  ' · '+elapsed(u.ms)
const usageLog=job=>job.steps.map(step=>`<details><summary>第 ${step.index} 批 · ${stateName[step.state]??'未核实'} · ${fmt(step.tokens)} Token</summary>
  <pre>${esc(step.prompt)}</pre><pre>${esc(step.text??step.error??'尚无回复')}</pre></details>`).join('')

export function coverage(v) {
  const facts=v.facts??v.memory??[]
  const items=[v.edited?'按你编辑的文本交接':v.version?'阶段摘要 V'+v.version+' 至第 '+v.through+' 轮':'',
    !v.edited && v.rounds?.length?'完整原文第 '+rangeText(v.rounds)+' 轮':'',
    !v.edited && v.excerpt?'第 '+v.excerpt+' 轮首尾摘录':'',
    facts.length?'记忆 '+facts.map(id=>'V'+id).join('、'):'',v.revoked?.length?'撤销 '+v.revoked.map(id=>'V'+id).join('、'):'']
  return items.filter(Boolean).join('　·　') || '仅发送本次问题'
}

function limits(v) {
  if (v.status && v.status!=='accepted') return '这次交接尚未采用，先前的会话与授权范围保持不变。'
  const scope=v.lookup
  const recall=scope?.rounds.length?'管家可按需查第 '+rangeText(scope.rounds)+' 轮的'+
    (scope.work?'原文、助手回执和核验结果，以及获准的项目记忆。':'问答原文。其他旧记录和记忆不共享。') :
    scope?.memory?'管家可按需查获准的项目记忆。':scope?'仅使用本次材料，不能回查此前的项目记录。':''
  const lines=[recall,v.overBudget?'交接空间不足以附上最近一轮。请调整范围、编辑文字或生成阶段摘要。':'',v.edited?'原轮次不计为完整送达，后续取材只沿用你确认的文字。':
    v.missing?.length?'未完整交接第 '+rangeText(v.missing)+' 轮'+(v.excerpt?'，其中第 '+v.excerpt+' 轮仅保留首尾':'')+'。':'',
    v.omittedSummary?'为带齐最近一轮，本次未附阶段摘要。':'',
    scope?.pending?'另有 '+scope.pending+' 轮待收尾的用户原话可按需查询。':'',
    v.excluded?'先前排除的 '+v.excluded+' 轮不会重新带入。':'',
    v.unselected?('另有 '+v.unselected+' 条记忆未列入本次材料。'):'']
  return lines.filter(Boolean).join(' ')
}

function summaryBox(v,client) {
  const {plan,usage:cost,last}=v.summary
  const previous=last && last.state!=='done'
  const offer=plan.parts && v.mode!=='return' && !['recent','none'].includes(v.range)
  if (!cost.calls && !offer) return ''
  const generated=plan.covered?'增量更新':'生成阶段摘要'
  return `<details class="quote" ${v.missing.length||previous?'open':''}><summary>阶段摘要${cost.calls?' · '+usage(cost):' · 可选'}</summary>
    ${previous?'<p class="warning">'+esc(last.error??'上次整理尚未完成')+' 原文和上次成功版本保留。</p>':''}
    ${last?'<details><summary data-log="'+last.id+'">查看最近一次整理的材料与用量</summary><div></div></details>':''}
    ${offer?`<div class="tiny">用 ${esc(client(v.source).name)} 的独立会话整理第 ${plan.from}–${plan.to} 轮，${plan.recent?'保留近期 '+plan.recent+' 轮原文':'交接时另带最近一轮，超长时显示摘录'}。
      预计额外请求 ${plan.parts} 次，输入约 ${fmt(plan.estimatedInput)} Token。完成后回到预览。</div>
      ${button('handoff-stage',(previous?'已核对上次调用，':'')+generated,'book','','outline')}`:''}</details>`
}

function form(v,request,client) {
  const returning=v.mode==='return'
  const options=[['auto','推荐范围'],['renew','重新交接，可编辑'],['recent','仅最近 3 轮'],['none','仅本次问题']]
  const note=limits(v)
  return `<section class="handoff">
    <div class="route"><strong>${esc(client(v.source).name)}　→　${esc(client(v.client).name)}</strong>
    <select id="handoff-range" aria-label="交接范围">${options.map(([id,name])=>`<option value="${id}" ${id===v.range?'selected':''}>${name}</option>`).join('')}</select></div>
    <p class="tiny">${esc(v.reason)}${returning?'':' 保留当前平台对话，在目标客户端新建原生段。'}</p>
    <div id="coverage">${esc(coverage(v))}</div>
    <div class="warning" id="missing">${esc(note)}</div>
    <details class="payload" ${v.range==='renew'||v.overBudget?'open':''}>
      <summary>${returning?'查看实际补发内容':'查看或调整交接材料'} · 约 ${fmt(v.estimatedInput)} Token</summary>
      ${returning?'<pre>'+esc(v.text)+'</pre><small>调整材料时请先选「重新交接」，以免原会话仍含删减内容。</small>':
        '<textarea aria-label="实际交接材料" spellcheck="false" id="handoff-text"></textarea><small id="payload-meta">修改过的材料将作为新的交接范围。</small>'}
      <div id="handoff-sources">${v.refs.length?'原文编号　'+v.refs.map(r=>'第 '+r.number+' 轮 '+r.ids.map(i=>'#'+i).join(' ')).join('　'):''}</div>
    </details>
    ${request.attachments?.length?'<p class="tiny">本次发送的附件 · '+request.attachments.map(f=>esc(f.name)).join('、')+'。不重发历史附件原件。</p>':''}
    <details><summary>本次问题${request.model?' · '+esc(request.model):''}${request.effort?' · '+esc(request.effort):''}</summary><pre>${esc(request.text?.trim()?request.text:'请查看这次发送的附件。')}</pre></details>
    ${summaryBox(v,client)}
    <div class="line-bar">${button('dismiss','取消')}${button('handoff-approve',returning?'接回并发送':'确认并发送','up',v.overBudget?'disabled':'','primary')}</div></section>`
}

export function createHandoff({api,command,client,showModal,side,current,refresh,toast,getDrawer}) {
  let pending
  function cancel() {
    const state=pending
    pending=null
    state?.resolve(null)
  }
  $('modal').addEventListener('close',()=>{if (!$('modal').open) cancel()})
  async function load(state,range) {
    const sequence=++state.sequence
    state.loading=true
    const request=state.request
    const next=await api('handoff-preview',{...request,op:'handoff-preview',range})
    if (state!==pending || state.sequence!==sequence || current()?.id!==request.thread) return
    if (!next.required) {
      pending=null
      state.resolve({})
      return
    }
    state.preview=next
    state.loading=false
    showModal('handoff',modes[next.mode],form(next,request,client))
    const editor=$('handoff-text')
    const choice=$('handoff-range')
    if (editor) {
      editor.value=next.text
      // Browsers normalize CRLF in textarea.value. An untouched editor
      // must use the exact original quote, including its line endings.
      state.initialValue=editor.value
      editor.oninput=()=>{
        const changed=editor.value!==state.initialValue
        const payload=editor.closest('details').querySelector('summary')
        payload.textContent='查看或调整交接材料 · '+(changed?fmt([...editor.value].length)+' 字符':'约 '+fmt(next.estimatedInput)+' Token')
        $('coverage').textContent=changed?'仅使用下方编辑后的文字和本次问题':coverage(next)
        $('missing').textContent=changed?'仅沿用编辑后的文字。原会话不再直接接回，管家不能回查此前的原文、助手记录和记忆。':limits(next)
        $('payload-meta').textContent=changed?fmt(editor.value.length)+' / '+fmt(next.limit):'修改过的材料将作为新的交接范围。'
        $('handoff-sources').hidden=changed
        choice.disabled=changed
        const quote=$('dialog-content').querySelector('.quote')
        if (quote) quote.hidden=changed
        $('dialog-content').querySelector('[data-op=handoff-approve]').disabled=changed?editor.value.length>next.limit:next.overBudget
      }
    }
    choice.onchange=()=>{
      choice.disabled=true
      load(state,choice.value).catch(error=>{toast(error.message+' 请取消并重新预览。')})
    }
    const log=$('dialog-content').querySelector('[data-log]')
    if (log) log.addEventListener('click',async()=>{
      try {
        const job=await api('summary-job',{thread:request.thread,job:log.dataset.log})
        if (state===pending) log.nextElementSibling.innerHTML=usageLog(job)
      } catch (e) {toast(e.message)}
    })
  }
  function confirm(request) {
    cancel()
    const {promise,resolve,reject}=Promise.withResolvers()
    const state=pending={request,resolve,reject,sequence:0}
    load(state,'auto').catch(error=>{
      if (state===pending) {pending=null;reject(error)}
    })
    return promise
  }
  function progress(job) {
    const state=pending
    if (!state?.job || state.loading) return
    if (job?.id===state.job) {
      showModal('handoff','正在整理阶段摘要',`<p>已完成 ${job.completed} / ${job.parts} 批 · ${usage(job.usage)}</p>
        <p class="tiny">关闭窗口后继续整理，当前问题仍是草稿。</p>
        <div class="line-bar">${button('dismiss','关闭')}${button('handoff-stop','停止摘要','stop','data-id="'+job.id+'"','outline')}</div>`)
    } else {
      state.job=null
      load(state,state.preview.range).catch(e=>toast(e.message+' 请重新预览。'))
    }
  }
  async function act(el) {
    const {op,id,batch}=el.dataset
    const state=pending
    const thread=current()?.id
    const v=state?.preview
    if (op==='handoff-stop') {
      await command({op:'stop-summary',thread,job:id})
      return refresh(true)
    }
    if (op==='handoff-receipt') {
      const r=await api('handoff-receipt',{thread,batch})
      if (thread!==current()?.id) return
      return side('交接记录',`<h3>${modes[r.mode]} · ${resultName[r.status]}</h3>
        <p>${esc(client(r.from).name)} → ${esc(client(r.client).name)}</p>
        <p class="tiny">${esc(r.reason)}</p><p>${esc(coverage(r))}</p><p class="warning">${esc(limits(r))}</p>
        <pre>${esc(r.text??'未进入发送步骤')}</pre>
        ${r.call?button('record','查看提交原文 #'+r.call,'external','data-id="'+r.call+'"','outline'):''}`,{op,batch})
    }
    if (op==='handoff-review') {
      const row=await api('record',{thread,id:Number(id)})
      if (thread!==current()?.id) return
      return showModal('delivery','核对发送结果',`<p>${esc(client(row.meta.client).name)} 没有明确返回结果。请核对原客户端，工作台不会自动重发。</p>
        <details><summary>本次提交材料 #${row.id}</summary><pre>${esc(row.input)}</pre></details>
        <details><summary>已收到的内容</summary><pre>${esc(row.output||'尚无内容')}</pre></details>
        <p class="tiny">确认后保留原记录，放弃使用这次未确认的回复。下次切换会重新核对范围。</p>
        <div class="line-bar">${button('dismiss','取消')}${button('handoff-checked','已核对，放弃本次结果','check',
        'data-batch="'+batch+'" data-hash="'+el.dataset.hash+'"','primary')}</div>`)
    }
    if (op==='handoff-checked') {
      await command({op:'review-delivery',thread,batch,hash:el.dataset.hash,checked:true})
      $('modal').close()
      await refresh(true)
      if (getDrawer()?.op==='handoff-receipt' && getDrawer().batch===batch) return act({dataset:{op:'handoff-receipt',batch}})
      return
    }
    if (op==='handoff-jobs') {
      const summary=await api('summary-state',{thread})
      if (thread!==current()?.id) return
      return side('阶段摘要',`<p class="tiny">仅用于交接，独立于官方客户端的原生上下文压缩。</p><p>${usage(summary.usage)}</p>
        ${summary.latest?'<h3>V'+summary.latest.version+' · 至第 '+summary.latest.through+' 轮</h3><pre>'+esc(summary.latest.text)+'</pre>':''}
        ${summary.jobs.map(j=>button('handoff-job',time(j.created)+' · '+stateName[j.state]+' · 第 '+j.from+'–'+j.to+' 轮','book','data-id="'+j.id+'"','tree')).join('')||'<p>还没有阶段摘要。</p>'}`,{op})
    }
    if (op==='handoff-job') {
      const job=await api('summary-job',{thread,job:id})
      if (thread!==current()?.id) return
      return side('摘要调用记录',`<p>${esc(client(job.client).name)} · ${stateName[job.state]}</p>
        <p class="tiny">${usage(job.usage)}</p><p class="warning">${esc(job.error)}</p>${usageLog(job)}`,{op})
    }
    if (!state || !v || state.loading || state.job || state.request.thread!==thread) return
    const editor=$('handoff-text')
    const edited=editor && editor.value!==state.initialValue
    if (op==='handoff-approve') {
      pending=null
      $('modal').close()
      state.resolve({handoff:{digest:v.digest,range:v.range,...(edited?{edited:editor.value}:{})}})
    }
    if (op==='handoff-stage' && !edited) {
      state.loading=true
      showModal('handoff','正在提交摘要请求','<p>当前问题尚未发送。</p>')
      const last=v.summary.last
      const result=await command({op:'stage-summary',thread,client:v.source,digest:v.summary.plan.digest,
        ...(last && last.state!=='done'?{checked:last.id}:{})})
      if (state!==pending) return
      state.job=result.job
      state.loading=false
      await refresh(true)
    }
  }
  return {confirm,progress,act,cancel}
}
