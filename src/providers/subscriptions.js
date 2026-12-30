import {randomUUID} from 'node:crypto'
import {DESK,check,windows} from '../common.js'
import {clients} from './official.js'
import {createNativeRoot,resumeNativeRoot,bindNativeRoot,nativeInvocation} from './native-isolation.js'
import {accountStatus,authorizeProfile,checkAccountStorage,loginMessage} from './login.js'
import {TemporaryThreads,reuseFailure} from './codex-existing.js'
import {confirmBlank,existingCodexStatus,openSubscription,subscriptionOptions} from './subscription-session.js'
import {unverified} from './native-host.js'
import {readGrokUsage} from './grok-usage.js'

const win=windows?await import('../windows/native.js'):null
const labels={
  signedOut:'尚未连接 · 在「订阅登录」中独立登录',
  starting:'正在核对独立目录与官方程序',waiting:'请在系统浏览器完成官方登录',
  verifying:'正在核对独立身份和会话索引',connected:'已独立登录 · 使用已有订阅',
  paused:'已在本工作台停用',failed:'未通过独立登录核验，当前不可用'
}
const ids=['codex','gemini','grok']
const busy=phase=>['starting','waiting','verifying'].includes(phase)
const timeout=()=>AbortSignal.timeout(22000)
const fresh=(phase,message)=>({phase,detail:message||labels[phase],revision:randomUUID()})
const stages={
  component:'获取或校验官方组件失败。请检查网络连接及本机可用空间，再重新登录。',
  init:'无法启动已核验的独立程序。请检查安装版本与运行权限。',
  empty:'独立目录不是未登录状态。已停止，不会使用已有身份。',
  login:'官方登录未完成。请检查授权页面和网络后重试。',
  verify:'独立登录未能在新进程恢复。未启用订阅。',
  index:'新目录的原生历史未确认是空的，已阻止发送。'
}

// A subscription generation is not a token. Its only purpose is to match
// the enrolled directory, vendor, identity and the exact role registrations.
// No authorization link, user identifier or credential is in the UI/ledger.
export class Subscriptions {
  #links=new Map()
  #jobs=new Map()
  #usage
  #states=new Map()
  #closed=false
  constructor(store,{testing=false}={}) {
    this.store=store
    this.zone=store.root===DESK?'live':'test'
    check((this.zone==='test')===testing,unverified)
    store.db.exec('CREATE TABLE IF NOT EXISTS native_accounts(client TEXT PRIMARY KEY, id TEXT, proof TEXT, identity TEXT, paused INTEGER)')
    // Opt-in is independent of a possible dedicated Codex login. Never
    // overwrite or implicitly switch the dedicated account.
    store.db.exec('CREATE TABLE IF NOT EXISTS codex_reuse(slot INTEGER PRIMARY KEY CHECK(slot=1), id TEXT NOT NULL, proof TEXT NOT NULL, identity TEXT NOT NULL, enabled INTEGER NOT NULL)')
    for (const client of ids) {
      const record=this.registration(client)
      this.#states.set(client,fresh(record?.paused?'paused':'signedOut'))
      if(!windows && client==='codex' && this.zone==='live' && this.#existing()?.enabled)this.start(client,true,true)
      else if (record && !record.paused) this.start(client,true)
    }
  }
  #existing(){
    return this.store.one('SELECT id,proof AS nativeProof,identity,enabled FROM codex_reuse WHERE slot=1')
  }
  canContinue(client,record){
    const link=this.#links.get(client)
    if(!link?.temporary)return !record?.ephemeral
    return !!record?.ephemeral && record.nativeAccount===link.id && link.threads.has(record.id)
  }
  registration(client){
    return this.store.one('SELECT id,proof AS nativeProof,identity,paused FROM native_accounts WHERE client=?',client)
  }
  scope(client){return {zone:this.zone,client,root:this.store.root,project:'subscription',role:'account'}}
  #update(client,phase,detail) {
    if (this.#closed) return
    this.#states.set(client,fresh(phase,detail))
    this.store.event(null,null,'subscription',{client,phase})
  }
  catalog() {
    return clients().map(item=>{
      const state=this.#states.get(item.id)
      if (!state) return item
      const available=this.#links.has(item.id) && state.phase==='connected'
      const canReuse=!windows && item.id==='codex' && this.zone==='live'
      const temporary=canReuse && !!this.#existing()?.enabled
      return {...item,...state,available,...(windows?{windows:true,needsDownload:!win.present(item.id)}:{}),canResume:!!this.registration(item.id),
        ...(canReuse?{canReuse,temporary,...(temporary&&available?{name:'Codex · 临时'}:{})}:{})}
    })
  }
  generation(client){return this.#links.get(client)?.id}
  #active(client){
    const link=this.#links.get(client)
    check(link && !this.#closed,'请先在本工作台连接订阅。')
    link.verify()
    return link
  }
  #install(client,account,record,temporary=false) {
    const {identity,id,nativeProof}=record
    const link=Object.freeze({account,identity,id,temporary,threads:temporary?new TemporaryThreads():null,verify:()=>{
      const current=temporary?this.#existing():this.registration(client)
      check(this.#links.get(client)===link && current?.id===id && !current.paused &&
        current.identity===identity && current.nativeProof===nativeProof && !this.#closed,unverified)
      if (temporary) {
        check(current.enabled===1,unverified)
        nativeInvocation(account)
      } else checkAccountStorage(account,{signed:true})
    }})
    if(temporary)this.store.exec('INSERT OR REPLACE INTO codex_reuse VALUES(1,?,?,?,1)',id,nativeProof,identity)
    else this.store.exec('INSERT OR REPLACE INTO native_accounts VALUES(?,?,?,?,0)',client,id,nativeProof,identity)
    this.#links.set(client,link)
    this.#update(client,'connected',temporary?'已复用本机 ChatGPT 登录 · 仅临时线程':undefined)
  }
  async open(client,profile,previous,signal){
    const link=this.#active(client)
    check(client===profile.client && (!previous || previous.nativeAccount===link.id),unverified)
    const session=await openSubscription(link,profile,previous,signal)
    try {
      link.verify()
      link.threads?.add(session)
      return session
    }catch(error){session.close();throw error}
  }
  options(client,signal){return subscriptionOptions(this.#active(client),signal)}
  start(client,restore=false,reuse=false){
    check(ids.includes(client) && !this.#closed && !this.#jobs.has(client) && !this.#links.has(client),unverified)
    check(!reuse || (!windows && client==='codex' && this.zone==='live'),unverified)
    const registered=restore?(reuse?this.#existing():this.registration(client)):null
    check(!restore || registered,unverified)
    const controller=new AbortController()
    const signal=AbortSignal.any([controller.signal,AbortSignal.timeout(windows?900000:300000)])
    const job={controller}
    this.#jobs.set(client,job)
    this.#update(client,reuse||restore?'verifying':'starting',reuse?'正在核对本机 Codex 的 ChatGPT 登录':undefined)
    const active=()=>{signal.throwIfAborted();check(!this.#closed && this.#jobs.get(client)===job,unverified)}
    let step='init'
    job.promise=(async()=>{
      await Promise.resolve()
      try {
        active()
        if(windows){
          step='component'
          if(!restore)this.#update(client,'starting',win.present(client)?'正在校验本地程序':'正在从官方获取并校验组件，请保持网络连接')
          await win.install(client,{download:!restore,signal})
          active()
          step='init'
          this.#update(client,'verifying','正在核对独立账号目录')
        }
        const scope=this.scope(client)
        const account=restore?resumeNativeRoot(scope,registered):createNativeRoot(scope)
        if(reuse){
          const identity=await existingCodexStatus(account,AbortSignal.any([signal,timeout()]))
          active()
          check(identity && (!registered || identity===registered.identity),unverified)
          const id=registered?.id??randomUUID()
          const nativeProof=registered?.nativeProof??bindNativeRoot(account,id)
          this.#install(client,account,{id,identity,nativeProof},true)
          return
        }
        const status=async()=>accountStatus(account,AbortSignal.any([signal,client==='grok'?AbortSignal.timeout(35000):timeout()]))
        if (restore) {
          step='verify'
          checkAccountStorage(account,{signed:true})
          check(registered.identity && registered.identity===await status(),unverified)
          active()
          this.#install(client,account,registered)
          return
        }
        const before=await status()
        step='empty'
        check(before===null,unverified)
        active()
        step='login'
        const identity=await authorizeProfile(account,signal,()=>{
          active()
          this.#update(client,'waiting')
        })
        active()
        this.#update(client,'verifying')
        step='verify'
        check(identity && await status()===identity,unverified)
        step='index'
        await confirmBlank(account,identity,AbortSignal.any([signal,AbortSignal.timeout(30000)]))
        active()
        const id=randomUUID()
        const nativeProof=bindNativeRoot(account,id)
        this.#install(client,account,{id,nativeProof,identity})
      } catch(error) {
        if (controller.signal.aborted) {
          this.#update(client,registered?.paused?'paused':'signedOut','本次登录已取消，未启用新身份。')
        } else {
          const detail=signal.aborted?'登录超时，未自动重试。':step==='init' &&
            /^需要已核签的 (?:Antigravity|Grok) CLI /.test(error.message)?error.message:stages[step]
          this.#update(client,'failed',reuse?reuseFailure(error):loginMessage(error)??detail)
        }
      } finally {this.#jobs.delete(client)}
    })()
    return job.promise
  }
  async action({client,action,revision}){
    const state=this.#states.get(client)
    check(!this.#closed && state && state.revision===revision,'登录状态已经变化，请查看当前状态。')
    if (action==='usage') {
      check(!windows && client==='grok' && state.phase==='connected',unverified)
      const link=this.#active(client)
      if(this.#usage?.link===link)return this.#usage.promise
      const controller=new AbortController()
      const job={controller,link}
      this.#usage=job
      job.promise=readGrokUsage(link,controller.signal).catch(()=>{throw new Error('套餐查询已停止，请核对当前登录。')})
        .finally(()=>{if(this.#usage===job)this.#usage=undefined})
      return job.promise
    }
    if (action==='cancel') {
      const job=this.#jobs.get(client)
      check(job && busy(state.phase),'没有进行中的登录。')
      job.controller.abort()
      await job.promise
    } else if (action==='pause'){
      const existing=client==='codex' && this.zone==='live' && !!this.#existing()?.enabled
      check((this.#links.has(client)||existing) && !this.#jobs.has(client),unverified)
      if (client==='grok')this.#usage?.controller.abort()
      this.#links.delete(client)
      if(existing)this.store.exec('UPDATE codex_reuse SET enabled=0 WHERE slot=1')
      else this.store.exec('UPDATE native_accounts SET paused=1 WHERE client=?',client)
      this.#update(client,'paused')
    } else {
      check(!busy(state.phase) && !this.#links.has(client) && ['login','resume','reuse'].includes(action),unverified)
      if (client==='codex' && action!=='reuse')check(!this.#existing()?.enabled,'请先停用复用模式。')
      this.start(client,action==='resume',action==='reuse')
    }
    return this.catalog()
  }
  get pending(){return this.#jobs.size>0}
  async ready(){await Promise.allSettled([...this.#jobs.values()].map(j=>j.promise))}
  async close() {
    this.#closed=true
    this.#usage?.controller.abort()
    for (const job of this.#jobs.values()) job.controller.abort()
    this.#links.clear()
    await Promise.allSettled([this.ready(),this.#usage?.promise])
  }
}
