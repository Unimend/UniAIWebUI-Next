// Only public picker fields cross this boundary. In particular, account and
// quota responses, raw errors and provider extensions never become UI data.
const labels = {
  available:'官方客户端已连接',
  unavailable:'未检测到可用的官方客户端',
  'login-required':'请在官方客户端登录已有订阅',
  'quota-reached':'官方客户端报告用量或速率受限，请在客户端查看',
  busy:'原会话仍被占用，请稍后再试',
  invalid:'官方客户端找不到原会话，已保留本地记录',
  unknown:'尚未确认官方客户端状态'
}
export const statusOf = status => ({status,detail:labels[status]})
export function clientDiagnostic(error) {
  if (error?.busyThread || error?.writerBusy) return statusOf('busy')
  if (error?.nativeInvalid) return statusOf('invalid')
  return statusOf(typeof error?.clientStatus==='string' && Object.hasOwn(labels,error.clientStatus) ?
    error.clientStatus : 'unknown')
}
export function codexStatus(info) {
  if (info === 'unauthorized') return 'login-required'
  if (['usageLimitExceeded','rateLimitExceeded','sessionBudgetExceeded'].includes(info)) return 'quota-reached'
}

export const hasChoice = value => value != null && value !== ''
export function confirmChoice(confirmed,message) {
  if (!confirmed) throw Object.assign(new Error(message),{notDispatched:true})
}
const valid = id => typeof id === 'string' && id.length > 0 && id.length <= 512 &&
  id.trim() === id && !/[\x00-\x1f\x7f]/.test(id)
// Pinned unified client advertises numbered Grok models and additional
// routers. Exclude aliases even when their display names contain “Grok”.
export const grokModel=id=>valid(id) && /^grok-\d+(?:\.\d+)*$/.test(id)
export function validateSelection(options,{model,effort} = {}) {
  if (!hasChoice(model) && !hasChoice(effort)) return {}
  const id = hasChoice(model) ? model : options?.model
  const selected = valid(id) && options?.models?.find(m=>m.id===id)
  confirmChoice(selected,'官方客户端未提供所选模型，请刷新可选模型')
  if (hasChoice(effort)) confirmChoice(valid(effort) && selected.efforts?.some(e=>e.id===effort),
    '当前模型未提供所选思考档位，请刷新可选档位')
  return {...(hasChoice(model)?{model}:{}),...(hasChoice(effort)?{effort}:{})}
}

function distinct(entries) {
  const ids = new Set()
  return entries.filter(({id})=>valid(id) && !ids.has(id) && ids.add(id))
}
const label = (name,id) => valid(name) ? name : id
export function codexCatalog(rows) {
  const models = distinct(rows.filter(row=>row && !row.hidden &&
    (!row.inputModalities || row.inputModalities.includes('text'))).map(row=>{
    const id = row.model ?? row.id
    const efforts = distinct((row.supportedReasoningEfforts??[]).map(e=>({
      id:e?.reasoningEffort,name:e?.reasoningEffort
    })))
    const preferred = efforts.some(e=>e.id===row.defaultReasoningEffort)
    return {id,name:label(row.displayName,id),efforts,...(preferred?{defaultEffort:row.defaultReasoningEffort}:{})}
  }))
  const current = rows.find(row=>row?.isDefault && !row.hidden)
  return {models,current:current?.model ?? current?.id}
}

// ACP config options are full snapshots. Only the active model's thought
// levels are known. A model change can replace every option and selector ID.
export function acpCatalog(client,session) {
  const option = category => session.configOptions?.find(o=>valid(o?.id) && (o.category ?? o.id)===category &&
    (!o.type || o.type==='select'))
  const grouped = selector => Array.isArray(selector?.options) ? selector.options.flatMap(o=>o?.options ?? [o]) : []
  const model = option('model')
  const thought = option('thought_level') ?? (client==='grok' ?
    session.configOptions?.find(o=>o?.id==='reasoning_effort' && (!o.type || o.type==='select')):null)
  const efforts = distinct(grouped(thought).map(o=>({id:o?.value,name:label(o?.name,o?.value)})))
  const current = model?.currentValue ?? session.models?.currentModelId
  const candidates = model ? grouped(model).map(o=>({id:o?.value,name:o?.name})) :
    (session.models?.availableModels??[]).map(o=>({id:o?.modelId,name:o?.name}))
  // The unified Grok client can also advertise auto routing and paid
  // third-party models. Only an explicit first-party ID is selectable.
  const match = client==='gemini' ? id=>valid(id)&&/gemini/i.test(id) : grokModel
  const models = distinct(candidates).filter(m=>match(m.id) || (client==='gemini' && match(m.name)))
    .map(({id,name})=>({id,name:label(name,id),efforts:id===current?efforts:[]}))
  if (client==='grok') {
    for(const m of models){
      const legacy=session.models?.availableModels?.find(o=>o?.modelId===m.id)
      const meta=legacy?._meta
      if (Number.isSafeInteger(meta?.totalContextTokens) && meta.totalContextTokens>0)
        m.contextWindow=meta.totalContextTokens
      if((meta?.supportsReasoningEffort??legacy?.supportsReasoningEffort)===false){m.efforts=[];continue}
      const levels=Array.isArray(meta?.reasoningEfforts)?meta.reasoningEfforts:[]
      const known=distinct(levels.map(level=>{
        const id=typeof level==='string'?level:level?.id??level?.value
        return {id,name:label(level?.name,id)}
      }))
      if(known.length && !m.efforts.length)m.efforts=known
      const suggested=levels.find(v=>v?.default===true || v?.value && v.value===meta?.reasoningEffort)
      const preferred=suggested?.id??suggested?.value??meta?.reasoningEffort
      if(m.efforts.some(e=>e.id===preferred))m.defaultEffort=preferred
    }
  }
  return {models,current,reported:match(current),offered:candidates.length,
    modelConfig:model?.id,effortConfig:thought?.id,
    effort:efforts.find(e=>e.id===thought?.currentValue)?.id}
}

export function picker(catalog,model,effort,status='available') {
  const selected = catalog?.models.find(m=>m.id===model)
  return {...statusOf(status),models:structuredClone(catalog?.models ?? []),
    ...(selected?{model}:{}),...(selected?.efforts.some(e=>e.id===effort)?{effort}:{})}
}
