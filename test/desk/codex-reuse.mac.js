import test from 'node:test'
import assert from 'node:assert/strict'
import {constants,cpSync,existsSync,mkdirSync,mkdtempSync,readdirSync,readFileSync,rmSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {randomUUID} from 'node:crypto'
import {execFileSync} from 'node:child_process'
import {ROOT,RUNTIME} from '../../src/common.js'
import {managedCodex} from '../../src/managed-codex.js'

// Simulated desktop and simulated Next installation. The real client can
// create an empty ephemeral thread offline. No turn or subscription is used.
test('Mac 官方程序 · 既有目录有自定义配置时仅建临时线程，原目录和配置保持原样',{
  skip:process.platform!=='darwin'||process.arch!=='arm64',timeout:30000
},t=>{
  managedCodex()
  const base=mkdtempSync('/private/tmp/uniai-codex-reuse-')
  t.after(()=>rmSync(base,{recursive:true,force:true}))
  const app=join(base,'UniAIWebUI-Next'),home=join(base,'fake'),native=join(home,'.codex')
  mkdirSync(app,{mode:0o700})
  mkdirSync(native,{recursive:true,mode:0o700})
  const id=randomUUID()
  const config='model_provider = "should-not-load"\n'
  writeFileSync(join(native,'installation_id'),id,{mode:0o644})
  writeFileSync(join(native,'config.toml'),config,{mode:0o600})
  for(const part of ['src','package.json'])cpSync(join(ROOT,part),join(app,part),{recursive:true})
  cpSync(join(RUNTIME,'codex'),join(base,'UniAI-Runtime','codex'),{recursive:true,mode:constants.COPYFILE_FICLONE})
  const probe=String.raw`
    import {prepareInstallation} from './src/installation.js'
    import {DESK} from './src/common.js'
    import {createNativeRoot} from './src/providers/native-isolation.js'
    import {startExistingCodex,confirmHost} from './src/providers/native-host.js'
    import {helloCodex} from './src/providers/login.js'
    import {Peer} from './src/providers/peer.js'
    import assert from 'node:assert/strict'
    prepareInstallation()
    const account=createNativeRoot({zone:'live',root:DESK,client:'codex',project:'subscription',role:'account'})
    const child=startExistingCodex(account,account,{offline:true})
    const rpc=new Peer(child,'codex')
    try{
      assert.equal(await helloCodex(rpc,account,AbortSignal.timeout(10000),account),null)
      confirmHost(child,account,account)
      const result=await rpc.rpc('thread/start',{ephemeral:true,cwd:account.cwd,modelProvider:'openai',
        approvalPolicy:'never',sandbox:'read-only'},10000)
      assert.equal(result.thread.ephemeral,true)
      assert.ok(result.thread.path==null)
      assert.equal(result.modelProvider,'openai')
      assert.equal(result.sandbox.type,'readOnly')
      assert.ok(!result.sandbox.networkAccess)
      await rpc.rpc('thread/unsubscribe',{threadId:result.thread.id},3500)
    }finally{rpc.close()}
  `
  execFileSync(process.execPath,['--input-type=module','-e',probe],{cwd:app,timeout:22000,
    env:{HOME:home,CFFIXED_USER_HOME:home,TMPDIR:base,LANG:'en_US.UTF-8',PATH:'/usr/bin:/bin'}})
  assert.deepEqual(readdirSync(native).sort(),['config.toml','installation_id'])
  assert.equal(readFileSync(join(native,'config.toml'),'utf8'),config)
  assert.equal(readFileSync(join(native,'installation_id'),'utf8'),id)
  assert.ok(!existsSync(join(app,'.local')))
})
