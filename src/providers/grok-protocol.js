// The xAI extensions mirror some ACP events. Never replay visible text or
// count both the streaming and terminal usage for a single prompt.
import {usageOf} from './peer.js'

const count=n=>Number.isSafeInteger(n) && n>=0 ? n:null
const valid=id=>typeof id==='string' && /^[a-z0-9][a-z0-9_.:-]{0,255}$/i.test(id)
export function grokEvent(turn,method,params) {
  if (!['session/update','x.ai/session_notification','x.ai/session/update'].includes(method.replace(/^_/,'')))return false
  const id=params._meta?.promptId
  if(id!=null){
    if(!valid(id) || turn.prompt && id!==turn.prompt)return false
    turn.prompt=id
  }
  const u=params.update
  if(!u)return false
  const used=count(u.sessionUpdate==='usage_update'?u.used:params._meta?.totalTokens)
  if(used!=null)turn.used=used
  if(u.sessionUpdate==='usage_update' && count(u.size)>0)turn.window=u.size
  if(u.sessionUpdate==='turn_completed' && ['error','rate_limit'].includes(u.stop_reason)) {
    const limit=u.stop_reason==='rate_limit' || u.agent_result?.code===-32003
    turn.failure=limit ? Object.assign(new Error('Grok 限流或套餐受限，请核对订阅后再试。'),{clientStatus:'quota-reached'}) :
      turn.failure ?? new Error('Grok 报告本轮未完成，已保留收到的内容。')
  }
  if(u.sessionUpdate==='response_completed'){
    const raw=u.usage
    const key=u.response_id??u.responseId??params._meta?.responseId
    const incoming=count(raw?.input_tokens), outgoing=count(raw?.output_tokens)
    if(valid(key) && incoming!=null && outgoing!=null && !raw.usageIsIncomplete){
      const seen=turn.responses??=new Map()
      const next={input:incoming+(count(raw.cache_creation_input_tokens)??0)+(count(raw.cache_read_input_tokens)??0),
        cached:count(raw.cache_read_input_tokens),output:outgoing}
      const previous=seen.get(key)
      if(previous && Object.keys(next).some(k=>previous[k]!==next[k]))turn.incomplete=true
      seen.set(key,next)
    } else turn.incomplete=true
  }
  return true
}
export function grokUsage(turn,result) {
  if(turn.failure)throw turn.failure
  const source=result._meta?.usage??result.usage
  const stats=usageOf(source)
  const contextWindow=turn.window
  const used=count(result._meta?.totalTokens)??turn.used
  const size={...(contextWindow?{contextWindow}:{}),...(used!=null?{contextUsed:used}:{})}
  if(source?.usageIsIncomplete)return {...usageOf(),...size}
  stats.cached??=count(source?.cacheReadInputTokens)
  if(stats.tokens==null && stats.input!=null && stats.output!=null)stats.tokens=count(stats.input+stats.output)
  const rows=Array.from(turn.responses?.values()??[])
  if(rows.length && stats.tokens==null && !turn.incomplete){
    const sum=key=>rows.some(r=>r[key]==null)?null:count(rows.reduce((n,r)=>n+r[key],0))
    stats.input=sum('input')
    stats.output=sum('output')
    stats.cached=sum('cached')
    if(stats.input!=null && stats.output!=null)stats.tokens=count(stats.input+stats.output)
  }
  return {...stats,...size}
}
