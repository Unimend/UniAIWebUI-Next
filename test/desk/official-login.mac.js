import test from 'node:test'
import assert from 'node:assert/strict'
import {readdirSync,existsSync} from 'node:fs'
import {homedir} from 'node:os'
import {join} from 'node:path'
import {fixture} from './provider-isolation-fixture.js'
import {createNativeRoot,bindNativeRoot} from '../../src/providers/native-isolation.js'
import {accountStatus,authorizeProfile,helloCodex} from '../../src/providers/login.js'
import {grokPath,hostSpec,startHost,confirmHost} from '../../src/providers/native-host.js'
import {AcpSession} from '../../src/providers/acp.js'
import {Peer} from '../../src/providers/peer.js'

for (const client of ['codex','gemini','grok']) {
  const installed=client==='grok'?existsSync(grokPath):client==='gemini'?existsSync(join(homedir(),'.local/bin/agy')):true
  test('隔离登录 · '+client+' 空目录、回调校验、取消和重启，未开浏览器，外网与提示均禁用',
    {skip:process.platform!=='darwin' || process.arch!=='arm64' || !installed,timeout:60000},async t=>{
    const scope=fixture(t,{client,project:'subscription',role:'account'})
    const account=createNativeRoot(scope)
    const controller=new AbortController()
    const status=()=>accountStatus(account,AbortSignal.timeout(16000),{offline:true})
    assert.equal(await status(),null)
    let opened=0
    const login=authorizeProfile(account,controller.signal,()=>{
      opened++
      controller.abort(new Error('预期取消'))
    },{dryRun:true})
    await assert.rejects(login,/预期取消/)
    assert.equal(opened,1)
    assert.equal(await status(),null)
    assert.ok(!readdirSync(account.config).includes('auth.json'))
    bindNativeRoot(account,'synthetic-login')
    const actor=createNativeRoot({...scope,project:'test-project',role:'manager'})
    const spec=hostSpec(account,actor,'connect',{offline:true})
    assert.ok(!spec.args[1].includes('remote tcp "*:443"'))
    assert.equal(spec.cwd,actor.cwd)
    assert.equal(spec.env.TMPDIR,actor.tmp)
    assert.ok(!('PATH' in spec.env))
    assert.ok(!spec.args.includes('--dangerously-skip-permissions'))
    assert.ok(spec.args.includes(({codex:'--no-daemon',gemini:'--no-server',grok:'--no-auto-update'})[client]))
    if (client!=='grok'){
      const child=startHost(account,actor,'connect',{offline:true})
      const peer=client==='codex'?new Peer(child,'codex'):new AcpSession(child)
      try {
        if (client==='codex') assert.equal(await helloCodex(peer,account,AbortSignal.timeout(10000)),null)
        else await peer.initialize(client)
        confirmHost(child,account,actor)
        assert.throws(()=>confirmHost(child,account,account))
      } finally {peer.close()}
    } else {
      assert.equal(spec.env.GROK_HOME,actor.config)
      assert.equal(spec.env.GROK_AUTH_PATH,join(account.config,'auth.json'))
      assert.equal(spec.env.HOME,account.home)
      assert.ok(spec.args.includes('--no-memory') && spec.args.includes('--no-subagents'))
      assert.equal(spec.args[spec.args.indexOf('--tools')+1],'read_file')
      assert.equal(spec.args[spec.args.indexOf('--disallowed-tools')+1],'read_file')
      assert.equal(spec.args[spec.args.indexOf('--storage-mode')+1],'local')
      assert.equal(spec.env.GROK_STORAGE_MODE,'local')
      assert.equal(spec.env.GROK_DISABLE_API_KEY_AUTH,'1')
      assert.ok(spec.args.includes('--no-leader'))
      assert.throws(()=>startHost(account,actor,'connect',{offline:true}))
      const peer=new AcpSession(startHost(account,account,'connect',{offline:true}))
      try {
        const caps=await peer.initialize('grok')
        confirmHost(peer.child,account,account)
        assert.throws(()=>confirmHost(peer.child,account,actor))
        assert.ok(caps.sessionCapabilities.list && caps.sessionCapabilities.resume)
        const page=await peer.rpc('session/list',{},10000)
        assert.deepEqual(page.sessions,[])
        assert.ok(!page.nextCursor)
      } finally { peer.close() }
    }
  })
}
