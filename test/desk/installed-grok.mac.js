import test from 'node:test'
import assert from 'node:assert/strict'
import {constants,cpSync,existsSync,mkdirSync,mkdtempSync,rmSync} from 'node:fs'
import {join} from 'node:path'
import {pathToFileURL} from 'node:url'
import {ROOT} from '../../src/common.js'
import {grokHost,grokVersion,verifyHostTree} from '../../src/providers/grok-runtime.js'
import {grokPath,verifyGrokInstall} from '../../src/providers/native-host.js'

// Exercise the installed layout without touching the installed data root.
// Clone just the two pinned program payloads into a private empty fixture.
test('分离安装 · Grok 原生状态和断网 ACP 不在账号或会话目录重复展开程序',{
  skip:process.platform!=='darwin'||process.arch!=='arm64'||!existsSync(grokPath)||!existsSync(grokHost),timeout:60000
},async t=>{
  const base=mkdtempSync('/private/tmp/uniai-managed-')
  t.after(()=>rmSync(base,{recursive:true,force:true}))
  const app=join(base,'UniAIWebUI-Next')
  mkdirSync(app,{mode:0o700})
  for(const part of ['src','package.json'])cpSync(join(ROOT,part),join(app,part),{recursive:true})
  const load=name=>import(pathToFileURL(join(app,'src',name+'.js')))
  const {LOCAL,DESK,RUNTIME}=await load('common')
  assert.equal(LOCAL,join(base,'UniAI-Data'))
  assert.equal(RUNTIME,join(base,'UniAI-Runtime'))
  const {build,grokHost:shared}=await load('providers/grok-runtime')
  const {grokPath:binary,hostSpec,startHost,confirmHost}=await load('providers/native-host')
  assert.equal(binary,join(RUNTIME,'grok',grokVersion,'grok'))
  assert.equal(shared,join(RUNTIME,'grok',grokVersion,'host','.grok','runtime',build))
  verifyGrokInstall(grokPath)
  verifyHostTree(grokHost)
  for(const [src,dst] of [[grokPath,binary],[grokHost,shared]])
    cpSync(src,dst,{recursive:true,mode:constants.COPYFILE_FICLONE})
  const {prepareInstallation}=await load('installation')
  const {createNativeRoot,bindNativeRoot}=await load('providers/native-isolation')
  const {accountStatus}=await load('providers/login')
  const {AcpSession}=await load('providers/acp')
  const {prepareGrok}=await load('providers/grok-launch')
  const {grokIPC}=await load('providers/grok-ipc')
  prepareInstallation()
  const scope={zone:'live',root:DESK,project:'subscription',role:'account',client:'grok'}
  const account=createNativeRoot(scope)
  assert.equal(await accountStatus(account,AbortSignal.timeout(16000),{offline:true}),null)
  const child=startHost(account,account,'connect',{offline:true})
  const peer=new AcpSession(child)
  try{await peer.initialize('grok');confirmHost(child,account,account)}finally{peer.close()}
  bindNativeRoot(account,'synthetic')
  const profile=createNativeRoot({...scope,project:'synthetic',role:'manager'})
  const spec=hostSpec(account,profile,'connect',{offline:true})
  const ipc=grokIPC()
  try{
    const node=prepareGrok(account,profile,spec,ipc)
    assert.equal(node,join(shared,'node/bin/node'))
    assert.ok(spec.env.GROK_HOME.startsWith(LOCAL+'/sessions/'))
    assert.ok(spec.env.GROK_AUTH_PATH.startsWith(LOCAL+'/accounts/'))
    assert.ok(!spec.args[1].includes('remote tcp "*:443"'))
    for(const root of [profile,account]) {
      assert.ok(!existsSync(join(root.home,'.grok','runtime',build)))
      assert.ok(!existsSync(join(root.config,'auth.json')))
    }
  }finally{ipc.close()}
})
