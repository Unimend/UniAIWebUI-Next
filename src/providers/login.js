import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {lstatSync,realpathSync} from 'node:fs'
import {join} from 'node:path'
import {check,sha,owned,windows} from '../common.js'
import {nativeInvocation} from './native-isolation.js'
import {startHost,unverified,grokVersion} from './native-host.js'
import {Peer} from './peer.js'
import {codexHome,verifyExistingConfig} from './codex-existing.js'

const run=promisify(execFile)
const urlError='官方客户端未提供可验证的本机登录地址，未打开浏览器。'
const loginError='未确认独立登录。请检查官方页面与网络，再从工作台登录。'
const badStore='专用客户端的状态文件位置或权限不符，已停止使用。'
const reasons={
  dns:'无法解析官方登录域名。独立会话没有发送消息。',
  tls:'官方登录的 TLS 证书未通过校验。未降低安全要求。',
  connect:'未能连接官方登录服务。请核对网络后重试。',
  callback:'未收到完整的官方授权回调。请回到工作台重新登录。',
  storage:'未能保存独立登录状态，已停止。不会复用个人钥匙串。',
  restore:'官方授权已返回，但新进程没有恢复独立登录。未启用订阅。',
  denied:'官方登录未获得授权，未启用订阅。',
  access:'客户端的独立登录环境缺少必要权限。未放开个人目录。'
}
// Match only stable failure classes. Do not return the URL, the account,
// diagnostics or stderr, even when failed OAuth responses contain them.
export function loginReason(value){
  const text=String(value??'').slice(-1200)
  if (/no such host|lookup [^\s]+:|name or service not known|failed to resolve|dns error|resolve host/i.test(text)) return 'dns'
  if (/tls|x509|certificate|unknown issuer/i.test(text)) return 'tls'
  if (/connection refused|connect error|send request|sending request|timed out|deadline exceeded|network is unreachable/i.test(text)) return 'connect'
  if (/access_denied|authorization denied|not allowed to sign in/i.test(text)) return 'denied'
  if (/failed to (?:save|store|persist)|unable to (?:save|store|persist)|cannot (?:save|store|persist)/i.test(text)) return 'storage'
  if (/callback|state mismatch|callback server/i.test(text)) return 'callback'
  if (/operation not permitted|permission denied/i.test(text) && !/falling back to file/i.test(text)) return 'access'
}
function loginFailure(code){
  const message=Object.hasOwn(reasons,code)?reasons[code]:loginError
  return Object.assign(new Error(message),{loginCode:code})
}
export function loginMessage(error) {
  return Object.hasOwn(reasons,error?.loginCode)?reasons[error.loginCode]:
    [badStore,urlError].includes(error?.message)?error.message:null
}
const pages={codex:['https://auth.openai.com/oauth/authorize','https://chatgpt.com/auth/authorize'],
  grok:['https://cursor.com/loginDeepControl'],
  gemini:['https://accounts.google.com/o/oauth2/auth','https://accounts.google.com/o/oauth2/v2/auth']}

// Never accept a browser-supplied URL. The OAuth callback goes directly to
// the signed client. Neither authorization codes nor tokens pass through RPC.
export function checkedLoginURL(client,value) {
  try {
    const url=new URL(value)
    check(typeof value==='string' && value.length<10000 && !url.hash && !url.username && !url.password &&
      Object.hasOwn(pages,client) && pages[client].includes(url.origin+url.pathname),urlError)
    const param=name=>{
      const values=url.searchParams.getAll(name)
      check(values.length===1 && values[0].length>0,urlError)
      return values[0]
    }
    if (client==='grok') {
      // 2.0.31 uses a challenge plus polling by the signed binary. There
      // is no caller-provided callback or authorization code in this flow.
      check(url.searchParams.size===6 && param('surface')==='grok-build' &&
        param('redirectTarget')==='cli' && param('mode')==='login' &&
        param('supportsSelectedTeamLogin')==='true' &&
        /^[A-Za-z0-9_-]{43}$/.test(param('challenge')) &&
        /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(param('uuid')),urlError)
      return url.href
    }
    const cb=new URL(param('redirect_uri'))
    check(cb.protocol==='http:' && (cb.hostname==='localhost' || cb.hostname==='127.0.0.1') &&
      Number(cb.port)>1024 && cb.pathname==='/auth/callback' && !cb.search && !cb.hash &&
      !cb.username && !cb.password && param('response_type')==='code' && param('code_challenge_method')==='S256' &&
      param('code_challenge').length>=32 && param('state').length>=8 && param('client_id'),urlError)
    for (const key of url.searchParams.keys())
      check(!/^(?:access_token|refresh_token|token|id_token|code|password|client_secret|code_verifier)$/i.test(key),urlError)
    return url.href
  } catch { throw new Error(urlError) }
}

async function openPage(client,url) {
  const official=checkedLoginURL(client,url)
  try {
    if(windows)await (await import('../windows/shell.js')).openLogin(official)
    else await run('/usr/bin/open',[official],{timeout:10000,env:{LANG:'C'}})
  }
  catch { throw new Error('无法打开默认浏览器。请回到 4397 重新登录。') }
}

// Inspect metadata only. Never read, copy, link or pass native token files.
export function checkAccountStorage(account,{signed=false}={}) {
  nativeInvocation(account)
  const codex=account.client==='codex'
  const grok=account.client==='grok'
  const paths=codex?['auth.json','sessions','archived_sessions','session_index.jsonl']:
    grok?['auth.json','sessions','agent-host','config.toml','daemon','logs']:
    ['.gemini','.gemini/config','.gemini/antigravity-cli','.gemini/antigravity-cli/conversations',
      '.gemini/antigravity-cli/antigravity-oauth-token-unified','.gemini/antigravity-cli/conversation_summaries.db','.gemini/antigravity-cli/daemon']
  for(const rel of paths) {
    const path=join(codex||grok?account.config:account.home,rel)
    const st=lstatSync(path,{throwIfNoEntry:false})
    const auth=rel==='auth.json'||rel.endsWith('/antigravity-oauth-token-unified')
    if (!st && !(signed && auth)) continue
    const file=auth||rel.endsWith('.json')||rel.endsWith('.jsonl')||rel.endsWith('.db')||rel.endsWith('.toml')
    check(st && (file ? st.isFile() && st.nlink===1 : st.isDirectory()) &&
      realpathSync(path)===path && owned(st,auth?0o077:0o022),badStore)
  }
}

async function finish(child,stop) {
  if (child.exitCode==null && !child.signalCode) {
    if (!child.stdin.destroyed) child.stdin.end()
    const timer=setTimeout(()=>child.kill('SIGKILL'),2500)
    try { await stop } finally { clearTimeout(timer) }
  }
}

function childRun(account,action,signal,offline=false){
  checkAccountStorage(account)
  signal.throwIfAborted()
  const child=startHost(account,account,action,{offline})
  const stop=new Promise(resolve=>{
    child.once('error',()=>resolve(null))
    child.once('close',code=>resolve(code))
  })
  child.stdin.on('error',()=>{})
  const cancel=()=>child.kill()
  signal.addEventListener('abort',cancel,{once:true})
  return {child,stop,async end(){
    signal.removeEventListener('abort',cancel)
    await finish(child,stop)
  }}
}

export function codexIdentity(result) {
  if (!result?.account) return null
  check(result.account.type==='chatgpt',unverified)
  const who=result.userId || result.account.email
  check(typeof who==='string' && who.trim(),unverified)
  return sha('codex/account/'+who)
}
export async function helloCodex(peer,account,signal,existingProfile) {
  const init=await peer.rpc('initialize',{clientInfo:{name:'uniai_next',title:'UniAI',version:'0.3.0'}},15000,signal)
  check(init?.codexHome===(existingProfile?codexHome():account.config),unverified)
  peer.send({method:'initialized'})
  if (existingProfile) {
    const actual=await peer.rpc('config/read',{includeLayers:false,excludeOrigins:true,cwd:existingProfile.cwd},12000,signal)
    verifyExistingConfig(actual,existingProfile)
  }
  return codexIdentity(await peer.rpc('account/read',{refreshToken:false},15000,signal))
}

async function googleStatus(account,signal,offline) {
  const {child,stop,end}=childRun(account,'check',signal,offline)
  let buf=''
  const input=b=>{buf=(buf+b).slice(-8192)}
  child.stdout.on('data',input)
  child.stderr.on('data',input)
  try {
    const code=await stop
    signal.throwIfAborted()
    if(code===1 && /not (?:logged|signed) in|not authenticated|unauthenticated|no credentials/i.test(buf)) return null
    check(code===0 && !/not (?:logged|signed) in|unauthenticated|no credentials/i.test(buf),loginError)
    const email=buf.match(/[\w.+-]+@[\w.-]+\.[\w-]+/)?.[0]
    return sha('gemini/account/'+(email??account.root))
  } finally { buf=''; await end() }
}

export function grokIdentity(info) {
  check(info?.cliVersion===grokVersion && info.latestStatus==='disabled',unverified)
  if (info.userEmail===null) return null
  check(typeof info.userEmail==='string' && /^[^\s@]{1,160}@[^\s@]{1,160}$/.test(info.userEmail),unverified)
  return sha('grok/account/'+info.userEmail.toLowerCase())
}

async function grokStatus(account,signal,offline) {
  const {child,stop,end}=childRun(account,'check',signal,offline)
  let data='',error=''
  child.stdout.on('data',b=>{data=(data+b).slice(-16000)})
  child.stderr.on('data',b=>{error=(error+b).slice(-1200)})
  try {
    const code=await stop
    signal.throwIfAborted()
    if (code!==0) throw loginFailure(loginReason(error))
    let info
    try { info=JSON.parse(data) } catch { throw new Error(unverified) }
    return grokIdentity(info)
  } finally { data=error=''; await end() }
}

export async function accountStatus(account,signal=AbortSignal.timeout(20000),{offline=false}={}) {
  if (account.client==='gemini') return googleStatus(account,signal,offline)
  if (account.client==='grok') return grokStatus(account,signal,offline)
  check(account.client==='codex',unverified)
  const {child,end}=childRun(account,'check',signal,offline)
  const peer=new Peer(child,'codex')
  try { return await helloCodex(peer,account,signal) }
  finally { await end() }
}

async function loginCodex(account,signal,show,offline){
  const {child,end}=childRun(account,'login',signal,offline)
  const peer=new Peer(child,'codex')
  const done=Promise.withResolvers()
  done.promise.catch(()=>{})
  let id
  peer.onAbort=()=>done.reject(new Error(loginError))
  peer.notify=(method,p)=>{
    if (method==='account/login/completed' && id && id===p?.loginId)
      p.success ? done.resolve() : done.reject(loginFailure(loginReason(p.error)))
  }
  try {
    check(!await helloCodex(peer,account,signal),unverified)
    const response=await peer.rpc('account/login/start',
      {type:'chatgpt',useHostedLoginSuccessPage:true,appBrand:'codex'},20000,signal)
    check(response?.type==='chatgpt' && typeof response.loginId==='string' && response.loginId,loginError)
    id=response.loginId
    signal.throwIfAborted()
    await show('codex',checkedLoginURL('codex',response.authUrl))
    await done.promise
    signal.throwIfAborted()
    id=null
  } finally {
    if (id && !peer.error) await peer.rpc('account/login/cancel',{loginId:id},2000).catch(()=>{})
    await end()
  }
}

async function loginBrowser(account,signal,show,offline){
  const {client}=account
  check(client==='gemini'||client==='grok',unverified)
  const pattern=client==='grok'?/https:\/\/cursor\.com\/loginDeepControl\?[^\s\x1b]+(?=[\s\x1b])/:
    /https:\/\/accounts\.google\.com\/[^\s]+(?=\s)/
  const {child,stop,end}=childRun(account,'login',signal,offline)
  let buf='',started=false,reason
  const ready=Promise.withResolvers()
  const capture=b=>{
    if (started) {
      const label=loginReason(b)
      if (label && (!reason || ['dns','tls','storage','connect'].includes(label))) reason=label
      return
    }
    buf=(buf+b).slice(-19000)
    const candidate=buf.match(pattern)
    if (!candidate) return
    started=true
    buf=''
    ready.resolve(candidate[0])
  }
  child.stdout.on('data',capture)
  child.stderr.on('data',capture)
  stop.then(()=>ready.reject(new Error(loginError)))
  const timer=setTimeout(()=>ready.reject(new Error(loginError)),20000)
  try {
    const url=checkedLoginURL(client,await ready.promise)
    signal.throwIfAborted()
    await show(client,url)
    if (await stop!==0) throw loginFailure(reason)
    signal.throwIfAborted()
  } finally {
    clearTimeout(timer)
    buf=''
    if (child.exitCode==null) child.kill()
    await end()
  }
}

export async function authorizeProfile(account,signal,onWaiting,{dryRun=false}={}) {
  const login=account.client==='codex'?loginCodex:loginBrowser
  try {
    const show=async (client,url)=>{
      signal.throwIfAborted()
      if (!dryRun) await openPage(client,url)
      onWaiting()
    }
    await login(account,signal,show,dryRun)
    signal.throwIfAborted()
    check(!dryRun,unverified)
    checkAccountStorage(account,{signed:true})
    const identity=await accountStatus(account,AbortSignal.any([signal,AbortSignal.timeout(20000)]))
    if (!identity) throw loginFailure('restore')
    return identity
  } catch(error) {
    signal.throwIfAborted()
    if (loginMessage(error) || error.message===unverified) throw error
    throw new Error(loginError)
  }
}
