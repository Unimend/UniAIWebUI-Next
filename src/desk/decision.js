import {check,sha} from '../common.js'

// Deterministic examples for the offline provider only. The Runtime never
// infers a manager's intent from these strings.
const tentative=/[?？]|(?:吗|么|如何|怎么样|行不行|可以不)[，,！。.! ]*$|要不要|能不能|可不可以|是否|如果|假如|假设|或许|也许|暂定|暂不|先不|不一定|考虑|讨论|建议|设想|候选|可能|待定|未定|还没定|没决定|尚未|举例|比如|例如|原话|转述|他说|她说|有人说|不代表|我没说|别记|不要记|不必记|不想|不同意|不确认|不决定|不赞同|不认可|反对|不确定|不支持|没说过|误写|不是真的|不想再|我没决定|先试|测试句|请翻译|解释这|翻译成|^\s*[>“"「『]|(?:what if|would|could|maybe|suggest|propose|consider|example|not decided)\b/iu
const confirmed=/以后(?:[，,\s]*)?(?:统一|一律|所有|都|必须|只用|采用|坚持|固定|默认|沿用|始终|按|改用|不要再|不再|不得)|(?:往后|今后|从现在起|从现在开始|此后|从今以后).{0,20}(?:统一|都|一律|按|采用|必须|不得|使用|不再|默认)|就(?:这么|这样|按.{1,36}|此)定|我(?:确认|决定|确定|同意)|(?:正式|最终)(?:决定|确定|定为|确认)|(?:确认|决定|确定)(?:采用|使用|沿用|选择|按|以后)|(?:统一|一律)(?:按|采用|使用|改用|遵循)|就按.{1,36}(?:做|执行|实施)|作为(?:项目)?(?:长期)?(?:规则|决定|约定)|(?:项目规则|项目约定)[：:]|(?:from now on|we have decided|i confirm|we will always)\b/iu
const retract=/撤销|撤回|作废|取消(?:原|之前|上次|此前|这|对)|停用(?:原|之前|上次|此前|这)|不再(?:采用|使用|执行|沿用)|(?:revoke|withdraw|retire)\b/iu
const correction=/更正|修正|改为|改用|改成|调整为|取代|替代|以.{1,40}为准|纠正|重新确定|更新.{1,24}(?:决定|规则|约定)|(?:replace|correct)\b/iu
const policy=/决定|规则|约定|要求|惯例|长期记忆|项目记忆|原计划|#?V\d+/iu
const reference=/(?:这个|那个|上面|上述|上一个|刚才|该|这套|这项|这种|前面|刚刚)(?:的)?(?:方案|做法|提议|建议|设计|约定|版本|方式|策略|思路|选项)|按(?:你说的|你提的|这个|刚才的|上面的)(?:做|执行|办)|就(?:这样|这么)定|(?:this|that) (?:approach|plan|proposal)/iu
const singleIntro=/^(?:建议|方案|提议|我建议|推荐方案|我的建议|唯一方案|统一方案|配色方案)[：: ]+/u
const quoted=/(?:^|\n)\s*(?:\x60{3}|~~~|>)|(?:翻译|复述|转述|改写|举例|示例|原话|假设|示范|摘录|引用|转发|样例|测试句|他(?:说|写)|她(?:说|写)|反对|不同意|不接受|未决定|待讨论)[^\n。]{0,64}[：:]\s*(?:\n|[“"「『])/u
export const cleanBasis=s=>s.trim().replace(singleIntro,'').replace(/\s*\n\s*/gu,' ').trim()
const sentences=text=>text.split(/(?<=[。！？!?；;\n])/u).map(s=>s.trim()).filter(Boolean)

export function decisionIntent(text) {
  const line=text.trim()
  if (line.length<4 || line.length>2200 || tentative.test(line)) return null
  if (retract.test(line) && (policy.test(line) || /^(?:请)?撤销(?:配色|字体|语言|风格)[。！! ]*$/u.test(line)) &&
    !/(?:，|,|改).{0,10}(?:采用|改为|使用|改用|换成)/.test(line)) return 'retire'
  if (correction.test(line) && (confirmed.test(line) || policy.test(line) || /^(请)?更正/.test(line))) return 'replace'
  if (confirmed.test(line)) return 'add'
  return null
}

export const pointsToPlan=text=>reference.test(text)
export function decisions(messages) {
  return (messages??[]).flatMap(row=>quoted.test(row.text)?[]:sentences(row.text).flatMap(text=>{
    const action=decisionIntent(text)
    return action?[{id:row.id,text,action}]:[]
  }))
}

// The manager chooses the operation, topic and significance. Only a real
// quotation may be labelled as the user's own words. An interpretation can
// be stored directly as manager-authored memory without claiming a quote.
export function citeOriginal(cmd,source) {
  check(source.messages && !source.delegated && typeof cmd.quote==='string' && cmd.quote.trim(),
    '引文缺少来源')
  const quote=cmd.quote.trim()
  const matches=source.messages.filter(m=>[m.text,...sentences(m.text)].some(line=>line.trim()===quote))
  check(matches.length===1,'引文与本轮用户原文不一致')
  const origin={source:'user',curator:'manager',cursor:matches[0].id,answer:source.cursor,quoteHash:sha(quote)}
  if (cmd.action==='retire') {
    check(!cmd.basis && cmd.text===undefined,'撤销时不能写入其他内容')
    return origin
  }
  let evidence=quote
  if (cmd.basis!==undefined) {
    const ref=cmd.basis
    check(ref && Number.isSafeInteger(ref.record) && ref.record>0 && typeof ref.quote==='string' && ref.quote.trim(),
      '缺少原文引用')
    const prior=source.prior?.(ref.record)
    check(prior && (prior.cursor===ref.record || prior.user===ref.record),'引用不属于获准的项目问答')
    const raw=prior.cursor===ref.record?prior.answer:prior.input
    check(raw.trim()===ref.quote.trim(),'引用与对应原文不一致')
    evidence=cleanBasis(raw)
    origin.basis=ref.record
    origin.basisHash=sha(raw.trim())
  }
  check(typeof cmd.text==='string' && cmd.text.trim()===evidence,'引文须对应原文，管家归纳请使用自己的署名')
  return origin
}
