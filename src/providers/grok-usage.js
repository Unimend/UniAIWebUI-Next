// An explicit, read-only plan query. The command never takes a session ID,
// prompt or user-supplied argument. Discard amounts and all account fields.
import {spawn} from 'node:child_process'
import {check} from '../common.js'
import {withGrokStatusRoot} from './native-isolation.js'
import {hostSpec,unverified} from './native-host.js'
import {prepareGrok} from './grok-launch.js'
import {grokIPC} from './grok-ipc.js'

const modes=new Set(['limited','unlimited','noPersonalLimit','disabled'])
const periods=new Set(['hourly','daily','weekly','monthly','yearly'])
export function grokUsageSummary(raw){
  const ok=raw?.status==='ok'
  const complete=ok && (raw.partialFailure==null || raw.partialFailure===false)
  const used=raw?.usedPercent
  const remaining=complete && Number.isFinite(used) && used>=0 && used<=100 ?
    Math.round((100-used)*100)/100:null
  const date=raw?.resetsAt
  const when=complete && typeof date==='string' &&
    /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(date)?Date.parse(date):NaN
  return {remaining,period:ok && periods.has(raw.period)?raw.period:null,
    resetsAt:Number.isFinite(when)?when:null,
    metered:ok && modes.has(raw.payAsYouGo?.mode)?raw.payAsYouGo.mode:'unknown',
    managed:raw?.status==='managedByTeam'}
}

async function run(account,profile,signal){
  const spec=hostSpec(account,profile,'connect')
  const ipc=grokIPC()
  try{
    prepareGrok(account,profile,spec,ipc)
    const {args,cwd,env}=spec
    check(args[3]==='--leader-socket' && args[4]===ipc.leader,unverified)
    const request=[...args.slice(0,5),'--no-auto-update','--storage-mode','local','usage','--json']
    signal.throwIfAborted()
    const child=spawn('/usr/bin/sandbox-exec',request,{cwd,env,stdio:['ignore','pipe','pipe']})
    let data='',failed=false,force
    const cancel=()=>{
      if(failed)return
      failed=true
      child.kill()
      force=setTimeout(()=>child.kill('SIGKILL'),3000)
    }
    const closed=new Promise(resolve=>{
      child.once('error',()=>{failed=true})
      child.stdout.on('error',cancel)
      child.stderr.on('error',cancel)
      child.stderr.resume()
      child.stdout.setEncoding('utf8')
      child.stdout.on('data',s=>{
        if(data.length+s.length>16384)cancel()
        if(!failed)data+=s
      })
      child.once('close',code=>resolve(code))
    })
    signal.addEventListener('abort',cancel,{once:true})
    try{
      const code=await closed
      signal.throwIfAborted()
      return grokUsageSummary(!failed&&code===0?JSON.parse(data):null)
    }finally{
      clearTimeout(force)
      data=''
      signal.removeEventListener('abort',cancel)
    }
  }finally{ipc.close()}
}

export async function readGrokUsage(link,signal){
  link.verify()
  signal.throwIfAborted()
  const result=await withGrokStatusRoot(link.account,profile=>
    run(link.account,profile,AbortSignal.any([signal,AbortSignal.timeout(30000)]))
  ).catch(()=>grokUsageSummary(null))
  signal.throwIfAborted()
  link.verify()
  return {...result,checkedAt:Date.now()}
}
