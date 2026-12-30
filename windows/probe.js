// Disposable GitHub-hosted Windows runner only. No credentials, model calls or project data.
import {mkdtempSync,mkdirSync,realpathSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {spawnSync} from 'node:child_process'
import assert from 'node:assert/strict'
import {specs} from '../src/windows/components.js'
if(process.platform!=='win32'||process.env.GITHUB_ACTIONS!=='true')throw Error('Use a clean Windows hosted runner')
const root=realpathSync.native(mkdtempSync(join(tmpdir(),'uniai-probe-')))
const sys=process.env.SystemRoot
// Resolve all module-level paths only after redirecting the disposable data
// directory. The same real host and client arguments as the release are used.
process.env.LOCALAPPDATA=root
mkdirSync(join(root,'UniAIWebUI-Next'))
const {DESK}=await import('../src/common.js')
const {prepareInstallation}=await import('../src/installation.js')
const {install}=await import('../src/windows/native.js')
const {accountStatus,helloCodex}=await import('../src/providers/login.js')
const {createNativeRoot}=await import('../src/providers/native-isolation.js')
const {startHost,confirmHost}=await import('../src/providers/native-host.js')
const {AcpSession}=await import('../src/providers/acp.js')
const {Peer}=await import('../src/providers/peer.js')
prepareInstallation()
for(const client of Object.keys(specs)){
  try{
    const exe=await install(client,{download:true})
    const cwd=join(root,client)
    mkdirSync(cwd)
    const env={SystemRoot:sys,WINDIR:sys,PATH:join(sys,'System32'),TEMP:cwd,TMP:cwd,HOME:cwd,USERPROFILE:cwd,
      LOCALAPPDATA:cwd,APPDATA:cwd,CODEX_HOME:cwd,GROK_HOME:cwd,GROK_STORAGE_MODE:'local',
      GROK_DISABLE_API_KEY_AUTH:'1',GROK_DISABLE_AUTOUPDATER:'1',GROK_TELEMETRY_ENABLED:'false'}
    const exec=(args)=>spawnSync(exe,args,{env,cwd,encoding:'utf8',windowsHide:true,timeout:35000})
    const v=exec(['--version'])
    console.log(client,'version',v.status, (v.stdout+v.stderr).match(/\d+\.\d+\.\d+[-.a-z0-9]*/i)?.[0]??'unknown')
    const args=client==='codex'?['--no-daemon','-c','cli_auth_credentials_store="file"','login','status']:
      client==='gemini'?['--no-server','login','--status']:['--no-auto-update','--storage-mode','local','about','--json']
    const r=exec(args)
    let info
    if(client==='grok'){
      try{
        const x=JSON.parse(r.stdout)
        info=[x.cliVersion,x.latestStatus,x.userEmail===null]
      }catch{info='no valid status'}
    }
    console.log(client,'empty profile',r.status,/not (?:logged|signed) in|not authenticated|unauthenticated|no credentials/i.test(r.stdout+r.stderr),info??'')
    if(r.error)throw r.error
    assert.equal(v.status,0)
    assert.equal(r.status,client==='grok'?0:1)
    if(client==='gemini'){
      const options=exec(['--no-server','acp','--help'])
      console.log('acp supports sandbox',options.status,(options.stdout+options.stderr).includes('--sandbox'))
    }
    if(client==='codex'){
      const options=exec(['--no-daemon','app-server','--stdio','--help'])
      console.log('app-server accepts stdin',options.status)
    }
    const account=createNativeRoot({zone:'live',client,root:DESK,project:'subscription',role:'account'})
    const initial=await accountStatus(account,AbortSignal.timeout(40000))
    assert.ok(initial===null,'Expected an empty account')
    console.log('PASS',client,'application confirmed an empty account')
    const child=startHost(account,account,'connect')
    const peer=client==='codex'?new Peer(child,'codex'):new AcpSession(child)
    try{
      if(client==='codex'){
        const identity=await helloCodex(peer,account,AbortSignal.timeout(20000))
        assert.ok(identity===null)
        const {data}=await peer.rpc('thread/list',{limit:1},15000)
        assert.equal(data?.length,0)
      }else{
        const caps=await peer.initialize(client)
        assert.ok(caps.sessionCapabilities?.list && (caps.sessionCapabilities.resume || caps.loadSession),'Expected list and resume support')
        confirmHost(child,account,account)
        // This client requires account authorization even to list a new
        // profile. Only its precise signed-out refusal is expected here.
        // No equivalent exception exists in production confirmBlank().
        try{
          const {sessions}=await peer.rpc('session/list',{},20000)
          assert.equal(sessions?.length,0)
        }catch(error){
          if(client!=='gemini' || error.code!==-32000 || error.clientStatus!=='login-required')throw error
          console.log('PASS',client,'ACP initialized and signed-out session/list requires login')
          continue
        }
      }
      confirmHost(child,account,account)
      console.log('PASS',client,'host identity, protocol, independent empty history')
    }finally{peer.close()}
  }catch(e){
    console.log(client,'verification failed',e.message.slice(0,200))
    process.exitCode=1
  }
}
