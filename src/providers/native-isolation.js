import {randomUUID} from 'node:crypto'
import {closeSync,constants,fstatSync,lstatSync,mkdirSync,openSync,readFileSync,realpathSync,rmSync,writeFileSync} from 'node:fs'
import {isAbsolute,join,resolve,sep,dirname} from 'node:path'
import {tmpdir} from 'node:os'
import {privateDirectory,readInstallation} from '../installation.js'
import {DESK,LOCAL,ROOT,RUNTIME,sha,owned,windows} from '../common.js'

// Only Runtime-issued handles can be sealed. A path from a browser, an old
// session ID or a copied database row cannot select an arbitrary native HOME.
const handles = new WeakMap()
const proofFormat = /^nr1\.([a-f0-9]{64})\.([a-f0-9]{32})\.([a-f0-9]{64})$/
const text = value => typeof value==='string' && value.length>0 && value.length<=1024 &&
  value.trim()===value && value.isWellFormed() && !/[\x00-\x1f\x7f]/.test(value)
function requireOwned(ok) {
  if (!ok) throw Object.assign(new Error('无法确认独立客户端目录与原会话的归属，消息未发送。'),{
    isolationBlocked:true,notDispatched:true,clientStatus:'unavailable'
  })
}
function guarded(fn) {
  try { return fn() }
  catch (error) {
    if (error?.isolationBlocked) throw error
    // Never put a local path or a native identifier in the public error.
    requireOwned(false)
  }
}
function normalizeScope({zone,root,project,role,client}) {
  requireOwned(text(root) && isAbsolute(root) && resolve(root)===root &&
    text(project) && text(role) && text(client) && /^[a-z][a-z0-9_-]{0,47}$/.test(client))
  if (zone==='live') {
    requireOwned(root===DESK && ['codex','gemini','grok'].includes(client))
  } else {
    // Accept disposable, system-temporary roots only. Even a forged TMPDIR
    // must not redirect a test into the personal profile or the Next tree.
    requireOwned(zone==='test' && [ROOT,LOCAL,dirname(LOCAL),RUNTIME].every(p=>root!==p && !root.startsWith(p+sep)) &&
      (windows ? root.startsWith(realpathSync(tmpdir())+sep) :
        /^(?:\/private\/tmp|\/tmp|\/private\/var\/folders\/[\w-]+\/[\w-]+\/T)\/.+/.test(root)))
  }
  return Object.freeze({zone,root,project,role,client})
}
function directoryId(path,create=false,privateMode=true,exclusive=false) {
  if (create) {
    try { mkdirSync(path,{mode:0o700}) }
    catch (e) { if (exclusive || e.code!=='EEXIST') throw e }
  }
  const stat=lstatSync(path,{bigint:true})
  requireOwned(stat.isDirectory() && realpathSync(path)===path &&
    owned(stat,privateMode?0o077:0o022))
  return [stat.dev,stat.ino,stat.birthtimeNs].join('/')
}
function ownerTag({zone,root,client,project,role}) {
  const namespace=zone==='live'?readInstallation().namespace:root
  return sha(JSON.stringify([zone,namespace,client,project,role]))
}
function locate(scope,generation,create=false) {
  const {zone,root:desk,client}=scope
  const tag=ownerTag(scope)
  const base=zone==='live'?LOCAL:desk
  const ids=[directoryId(desk,false,false),directoryId(base,false,false)]
  function child(parent,name,fresh=false) {
    const path=join(parent,name)
    ids.push(directoryId(path,create,true,fresh))
    return path
  }
  const parent=child(child(child(base,zone==='live'?'sessions':'native'),zone),client)
  const claims=child(parent,'claims')
  // The client claim registry is shared by all its roles. Preserve every
  // original directory identity in the proof when relocating account homes.
  let actors=parent
  if (zone==='live' && scope.project==='subscription' && scope.role==='account') {
    const accounts=join(LOCAL,'accounts')
    privateDirectory(accounts,create)
    actors=join(accounts,client)
    privateDirectory(actors,create)
  }
  const identity=child(child(actors,tag),generation,true)
  // Binding records are siblings of the client's writable directory. They
  // are never included in its set of readable or writable sandbox paths.
  const root=child(identity,'profile',true)
  const home=child(root,'home',true), cwd=child(root,'work',true), tmp=child(root,'tmp',true)
  const config=child(root,'config',true), sqlite=child(root,'sqlite',true), xdg=child(root,'xdg',true)
  for (const name of ['config','cache','state','data','runtime']) child(xdg,name,true)
  const handle=Object.freeze({zone,client,root,home,cwd,tmp,config,sqlite,xdg})
  return {scope,generation,tag,handle,claims,identity,tree:sha(JSON.stringify(ids))}
}
function binding(state,id) {
  requireOwned(text(id))
  const session=sha(id)
  const digest=sha(JSON.stringify([state.tag,state.generation,state.tree,session]))
  return {proof:['nr1',state.tag,state.generation,digest].join('.'),
    files:[join(state.identity,'binding'),join(state.claims,session)]}
}
function assertMarker(path,proof) {
  requireOwned(lstatSync(path).isFile() && realpathSync(path)===path)
  const fd=openSync(path,constants.O_RDONLY|constants.O_NONBLOCK|constants.O_NOFOLLOW)
  try {
    const st=fstatSync(fd)
    requireOwned(st.isFile() && st.nlink===1 && owned(st) &&
      st.size===proof.length && readFileSync(fd,'utf8')===proof)
  } finally { closeSync(fd) }
}
function verify(state,{id,nativeProof,invalid}) {
  const {proof,files}=binding(state,id)
  requireOwned(!invalid && nativeProof===proof)
  for (const path of files) assertMarker(path,proof)
}
function verifiedHandle(handle) {
  const state=handles.get(handle)
  requireOwned(state && state.tree===locate(state.scope,state.generation).tree)
  if (state.previous) verify(state,state.previous)
  return state
}

export function createNativeRoot(scope) {
  return guarded(()=>{
    const state=locate(normalizeScope(scope),randomUUID().replaceAll('-',''),true)
    handles.set(state.handle,state)
    return state.handle
  })
}

export function bindNativeRoot(handle,id) {
  return guarded(()=>{
    const state=verifiedHandle(handle)
    if (state.previous) {
      requireOwned(state.previous.id===id)
      return state.previous.nativeProof
    }
    const {proof,files}=binding(state,id)
    // Never overwrite an old registration. A crash or a duplicate claim
    // leaves no usable half-binding and never transfers an existing ID.
    for (const path of files) writeFileSync(path,proof,{flag:'wx',mode:0o600,flush:true})
    state.previous=Object.freeze({id,nativeProof:proof})
    verify(state,state.previous)
    return proof
  })
}
export function resumeNativeRoot(scope,previous) {
  return guarded(()=>{
    const match=typeof previous?.nativeProof==='string' && proofFormat.exec(previous.nativeProof)
    requireOwned(match && !previous.invalid && text(previous.id))
    const owner=normalizeScope(scope)
    requireOwned(match[1]===ownerTag(owner))
    const state=locate(owner,match[2])
    verify(state,previous)
    state.previous=Object.freeze({id:previous.id,nativeProof:previous.nativeProof})
    handles.set(state.handle,state)
    return state.handle
  })
}
export function ownsNativeSession(scope,previous) {
  try { resumeNativeRoot(scope,previous); return true }
  catch { return false }
}

// Blank, offline launch specification only. There is no production command,
// account operation, ambient PATH or inherited user environment here.
export function nativeInvocation(handle) {
  return guarded(()=>{
    verifiedHandle(handle)
    const {client,cwd,home,tmp,config,sqlite,xdg}=handle
    const env={HOME:home,CFFIXED_USER_HOME:home,TMPDIR:tmp,LANG:'C',
      XDG_CONFIG_HOME:join(xdg,'config'),XDG_CACHE_HOME:join(xdg,'cache'),
      XDG_DATA_HOME:join(xdg,'data'),XDG_STATE_HOME:join(xdg,'state'),XDG_RUNTIME_DIR:join(xdg,'runtime')}
    if (client==='codex') Object.assign(env,{CODEX_HOME:config,CODEX_SQLITE_HOME:sqlite,SQLITE_HOME:sqlite})
    if (client==='grok') env.GROK_HOME=config
    return {cwd,env}
  })
}

// A fixed, read-only fixture exercises the kernel policy on macOS. No
// caller can supply a client executable, program options, or extra paths.
export function sandboxProfile(handle,{fixtureReader=false}={}) {
  return guarded(()=>{
    verifiedHandle(handle)
    requireOwned(!fixtureReader || handle.zone==='test')
    const sub=path=>'(subpath '+JSON.stringify(path)+')'
    return [
      '(version 1)','(deny default)',...(fixtureReader?['(import "dyld-support.sb")']:[]),
      '(deny network*)','(deny mach-lookup)','(deny process-fork)',
      '(allow file-read* '+sub(handle.cwd)+')',
      '(allow file-read* file-write* '+[handle.home,handle.tmp,handle.config,handle.sqlite,handle.xdg].map(sub).join(' ')+')',
      ...(fixtureReader ? [
        '(allow process-exec (literal "/bin/cat"))',
        '(allow file-read* file-map-executable (literal "/bin/cat"))',
        '(allow sysctl-read)'
      ] : [])
    ].join('\n')
  })
}

// A native account directory is always created by Runtime. It never comes
// from a browser-supplied location or a path in an environment variable.
export function verifyNativePair(account,profile) {
  guarded(()=>{
    const a=verifiedHandle(account)
    const p=verifiedHandle(profile)
    requireOwned(a.scope.role==='account' && a.scope.project==='subscription' &&
      a.scope.zone===p.scope.zone && a.scope.root===p.scope.root && a.scope.client===p.scope.client &&
      (account===profile || (a.previous && p.scope.role!=='account')))
  })
}

// Status checks use a new private generation. Never reuse or remove a
// profile belonging to a conversation, login, or any registered native ID.
export async function withGrokStatusRoot(account,query){
  const root=guarded(()=>{
    const s=verifiedHandle(account)
    requireOwned(s.previous && s.scope.role==='account' && s.scope.project==='subscription' &&
      s.scope.client==='grok')
    return createNativeRoot({...s.scope,role:'plan-status'})
  })
  try{ return await query(root) }
  finally{
    guarded(()=>{
      const s=verifiedHandle(root)
      requireOwned(!s.previous && s.scope.role==='plan-status' &&
        !lstatSync(join(s.identity,'binding'),{throwIfNoEntry:false}))
      handles.delete(root)
      rmSync(s.identity,{recursive:true,force:true})
    })
  }
}
