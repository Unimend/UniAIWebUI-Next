import {decisions,pointsToPlan,cleanBasis} from '../desk/decision.js'

// A small, deterministic demo. No model or repository is reachable here.
// It produces the same proposal as a provider. Runtime still verifies it.
const topicFor=text=>[
  [/颜色|配色|主色|色调|(?:红|绿|蓝|紫|黄|黑|白|灰|橙|青)色/,'配色'],
  [/语言|简体|繁体|英文|中文/,'语言'],[/字体|字号/,'字体'],
  [/标题/,'标题'],[/页面|网页/,'页面'],[/风格/,'风格']
].find(([key])=>key.test(text))?.[1]??'项目约定'

export function localMemory(data) {
  const request=data.request.trim(),facts=data.facts??[]
  if (/^(?:给我|请|帮我|请给我)?(?:给出|提供|推荐|设计|想|提)?(?:一个|一套)?(?:网页|页面)?配色方案[。！!？?]*$/.test(request))
    return '页面主色使用深绿色。'
  const read=request.match(/^(?:查看|回看|回顾|查询|核对)?第\s*(\d+)\s*轮(?:的原文|原文|内容)?[。？?]*$/)
  if (read) return {action:'inspect',round:Number(read[1])}
  const record=request.match(/^(?:查看|回看|原文)\s*#(\d+)$/)
  if (record) return {action:'inspect',record:Number(record[1])}
  const find=request.match(/^(?:搜|搜索|查|查找|查询)(?:项目)?(?:历史|原文)[：:\s]*(.+)$/u)
  if (find) return {action:'inspect',search:find[1]}
  const intents=decisions([{text:request}])
  if (!intents.length) return
  if (data.decisionBasis===undefined && intents.some(i=>pointsToPlan(i.text)))
    return {action:'inspect',record:'previous'}
  if (!data.facts && intents.some(item=>item.action!=='add'))
    return {action:'inspect',memory:request.slice(0,256).toWellFormed()}
  const changes=[],notes=[]
  for (const {action,text:quote} of intents) {
    const basis=pointsToPlan(quote)?data.decisionBasis:null
    const text=basis?cleanBasis(basis.quote):quote
    const topic=topicFor(text)
    const last=facts.find(m=>m.topic===topic && m.source==='user')
    const kind=last?.kind??(/必须|一律|不得|只允许|项目规则/.test(quote)?'rule':'decision')
    const item={action,kind,quote}
    if (action!=='retire') Object.assign(item,{topic,text})
    if (action!=='add') item.target=last?.version
    if (basis) item.basis=basis
    if ((action!=='add' && !last) || (pointsToPlan(quote) && !basis))
      return {action:'answer',answer:'缺少明确的方案或变更目标，尚未更改项目记忆。',memory:{action:'unchanged'}}
    changes.push(item)
    notes.push(action==='retire'?'撤销「'+topic+'」约定':'「'+text.replace(/[。！!]+$/u,'')+'」')
  }
  return {action:'answer',answer:'收到，'+notes.join('，')+'。',
    memory:changes.length===1?changes[0]:{action:'batch',changes}}
}

const locationOf=row=>row.round?'第 '+row.round+' 轮':'收尾待核对 · 用户原文'
export function localLookup(data) {
  if (data.history) return data.history.length?data.history.map(r=>locationOf(r)+' #'+r.id+'　'+r.snippet).join('\n'):'没有匹配的已授权原文。'
  if (data.round || data.record) {
    const item=data.round??data.record
    return locationOf(item)+' · #'+item.id+'\n'+item.text+(item.next?'\n此处仅展示首段，可通过原文编号继续查阅。':'')
  }
}
