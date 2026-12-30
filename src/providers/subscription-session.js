import {check} from '../common.js'
import {CodexSession} from './codex.js'
import {AcpSession} from './acp.js'
import {accountStatus,checkAccountStorage,helloCodex} from './login.js'
import {startHost,startExistingCodex,startGrokActor,confirmHost,unverified} from './native-host.js'
import {expired} from './codex-existing.js'
import {Peer} from './peer.js'
import {clientDiagnostic,grokModel} from './options.js'

// No caller can pass a custom executable, URL, environment, or writer ID.
// The only list request is for a freshly generated, signed-in *empty* Next
// root before it is approved. No personal directory is ever consulted.
export async function confirmBlank(account,identity,signal) {
  checkAccountStorage(account,{signed:true})
  const codex=account.client==='codex'
  const child=startHost(account,account,'connect')
  const peer=codex?new Peer(child,'codex'):new AcpSession(child)
  try {
    if (codex) {
      check((await helloCodex(peer,account,signal))===identity,unverified)
      confirmHost(child,account,account)
      const {data,nextCursor}=await peer.rpc('thread/list',{limit:1,modelProviders:[],
        sourceKinds:['cli','vscode','exec','appServer','subAgent','subAgentReview','subAgentCompact','subAgentThreadSpawn','subAgentOther','unknown']},15000,signal)
      check(Array.isArray(data) && !data.length && !nextCursor,unverified)
    } else {
      const caps=await peer.initialize(account.client)
      confirmHost(child,account,account)
      check(caps.sessionCapabilities?.list && (caps.sessionCapabilities.resume || caps.loadSession),unverified)
      const {sessions,nextCursor}=await peer.rpc('session/list',{},20000,signal)
      check(Array.isArray(sessions) && !sessions.length && !nextCursor,unverified)
    }
    signal.throwIfAborted()
  } finally { peer.close() }
}

// A reuse check has no thread, model request, user text or remote login.
// It is deliberately separate from the empty independent-profile check.
export async function existingCodexStatus(account,signal,{offline=false}={}) {
  const child=startExistingCodex(account,account,{offline})
  const peer=new Peer(child,'codex')
  try{
    const identity=await helloCodex(peer,account,signal,account)
    confirmHost(child,account,account)
    return identity
  }finally{peer.close()}
}

async function start(link,profile,signal) {
  signal.throwIfAborted()
  link.verify()
  const {account,identity}=link
  if (account.client==='gemini' || account.client==='grok') {
    const state=await accountStatus(account,AbortSignal.any([signal,AbortSignal.timeout(account.client==='grok'?35000:16000)]))
    check(identity===state,unverified)
    signal.throwIfAborted()
    link.verify()
    return new AcpSession(account.client==='grok' && account!==profile ?
      await startGrokActor(account,profile,signal) : startHost(account,profile,'connect'))
  }
  check(account.client==='codex',unverified)
  if(link.temporary) return new CodexSession(startExistingCodex(account,profile),{
    account,identity,signal,existingProfile:profile})
  return new CodexSession(startHost(account,profile,'connect'),{account,identity,signal})
}

export async function subscriptionOptions(link,signal) {
  let session
  try {
    session=await start(link,link.account,signal)
    const result=await session.probe(link.account.client,link.account.cwd)
    confirmHost(session.child,link.account,link.account)
    link.verify()
    if(link.account.client==='gemini' && result.status==='unknown' && !result.models?.length)
      return {...result,status:'available',detail:'已核对 Gemini 登录。此版本在建立会话时才返回模型，请用默认模型开始，随后可在此调整。'}
    return result
  } catch(error) {
    signal.throwIfAborted()
    return {...clientDiagnostic(error),models:[]}
  } finally {session?.close()}
}

export async function openSubscription(link,profile,previous,signal) {
  if(link.temporary && previous)throw Object.assign(new Error(expired),{notDispatched:true,nativeInvalid:true})
  let session
  const abort=()=>session?.close()
  try {
    session=await start(link,profile,signal)
    signal.addEventListener('abort',abort,{once:true})
    signal.throwIfAborted()
    await session.open(profile.client,profile.cwd,previous)
    if(profile.client==='grok')check(grokModel(session.modelId),'Grok 未确认订阅模型，本条未发送。')
    signal.throwIfAborted()
    link.verify()
    session.assertOwner=()=>{
      link.verify()
      confirmHost(session.child,link.account,profile)
    }
    session.assertOwner()
    return session
  } catch(error) {
    session?.close()
    signal.throwIfAborted()
    error.notDispatched=true
    throw error
  } finally { signal.removeEventListener('abort',abort) }
}
