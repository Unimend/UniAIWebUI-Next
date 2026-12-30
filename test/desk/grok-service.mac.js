import test from 'node:test'
import assert from 'node:assert/strict'
import {existsSync,readdirSync,lstatSync,writeFileSync} from 'node:fs'
import {once} from 'node:events'
import {spawn,spawnSync} from 'node:child_process'
import {join} from 'node:path'
import {setTimeout as delay} from 'node:timers/promises'
import {fixture} from './provider-isolation-fixture.js'
import {createNativeRoot,bindNativeRoot} from '../../src/providers/native-isolation.js'
import {grokPath,startHost,startGrokActor,confirmHost,hostSpec} from '../../src/providers/native-host.js'
import {AcpSession} from '../../src/providers/acp.js'
import {grokIPC} from '../../src/providers/grok-ipc.js'
import {prepareGrok} from '../../src/providers/grok-launch.js'

const skip=process.platform!=='darwin'||process.arch!=='arm64'||!existsSync(grokPath)
const stop=async child=>{
  if(child.exitCode!==null||child.signalCode)return
  const closed=once(child,'close')
  child.kill()
  const timer=setTimeout(()=>child.kill('SIGKILL'),3500)
  try{await closed}finally{clearTimeout(timer)}
}
async function setup(t){
  const scope=fixture(t,{client:'grok',role:'account',project:'subscription'})
  const account=createNativeRoot(scope)
  const init=new AcpSession(startHost(account,account,'connect',{offline:true}))
  try{await init.initialize('grok')}finally{init.close()}
  bindNativeRoot(account,'synthetic')
  return {account,role:role=>createNativeRoot({...scope,role,project:'sample'})}
}

test('Grok 真实官方后台 · 两个角色并行，独立目录、端口和 SQLite，拒绝错配与退出后复用',{
  skip,timeout:60000
},async t=>{
  const {account,role}=await setup(t)
  const hosts=[]
  try{
    for(const name of ['manager','A']){
      const profile=role(name)
      const ipc=grokIPC()
      const base=hostSpec(account,profile,'connect',{offline:true})
      const node=prepareGrok(account,profile,base,ipc)
      const {args,cwd,env}=base
      assert.equal(env.GROK_HOME,profile.config)
      assert.equal(env.GROK_AUTH_PATH,join(account.config,'auth.json'))
      assert.equal(env.PATH,'/var/empty')
      assert.ok(!args[1].includes('remote tcp "*:443"'))
      // Use the vendor's foreground service command in the empty fixture.
      // ACP itself only starts that service when there is a signed-in user.
      const cmd=[...args.slice(0,5),'--no-auto-update','agent-host','run',
        '--bundle',env.GROK_AGENT_HOST_BUNDLE,'--node-bin',node,
        '--hook-service-addon',env.GROK_AGENT_HOST_HOOK_SERVICE_ADDON,'--socket',ipc.socket]
      const child=spawn('/usr/bin/sandbox-exec',cmd,{cwd,env,stdio:['pipe','ignore','ignore']})
      hosts.push({child,profile,ipc,node})
      const until=Date.now()+15000
      while(!lstatSync(ipc.socket,{throwIfNoEntry:false})?.isSocket()){
        assert.ok(child.exitCode===null && !child.signalCode && Date.now()<until,'专用后台未启动')
        await delay(65)
      }
      ipc.verify(child,profile,node)
      assert.ok(readdirSync(join(profile.config,'agent-host')).includes('data.sqlite'))
      assert.ok(!existsSync(join(profile.config,'auth.json')))
    }
    const [a,b]=hosts
    assert.notEqual(a.ipc.dir,b.ipc.dir)
    assert.notEqual(a.profile.config,b.profile.config)
    assert.throws(()=>a.ipc.verify(a.child,b.profile,a.node))
    assert.throws(()=>a.ipc.verify(b.child,b.profile,b.node))
    assert.throws(()=>a.ipc.verify(a.child,a.profile,grokPath))
    a.ipc.verify(a.child,a.profile,a.node)
    assert.ok(!existsSync(join(account.config,'auth.json')))
    await stop(a.child)
    assert.throws(()=>a.ipc.verify(a.child,a.profile,a.node))
    b.ipc.verify(b.child,b.profile,b.node)
  }finally{
    await Promise.all(hosts.map(async ({child,ipc})=>{await stop(child);ipc.close()}))
  }
  assert.ok(hosts.every(h=>!existsSync(h.ipc.dir)))
})

test('Grok 离线 ACP 没有有效后台时禁止派发，执行进程不能读账号、其他角色或启动进程',{
  skip,timeout:40000
},async t=>{
  const {account,role}=await setup(t)
  const p=role('manager'),other=role('review')
  const child=startGrokActor(account,p,AbortSignal.timeout(12000),{offline:true})
  const peer=new AcpSession(child)
  try{
    const caps=await peer.initialize('grok')
    assert.ok(caps.sessionCapabilities?.list)
    const list=await peer.rpc('session/list',{},6000)
    assert.deepEqual(list.sessions,[])
    await assert.rejects(peer.rpc('session/new',{cwd:p.cwd,mcpServers:[]},7000),/登录/)
    assert.throws(()=>confirmHost(child,account,p),/专用后台/)
  }finally{peer.close()}
  const ipc=grokIPC()
  try{
    const spec=hostSpec(account,p,'connect',{offline:true})
    const node=prepareGrok(account,p,spec,ipc)
    const fixed=join(other.config,'test-data'),dummy=join(account.config,'auth.json')
    for(const path of [fixed,dummy])writeFileSync(path,'fixture',{flag:'wx',mode:0o600})
    // The test-only entry runs this fixed diagnostic in the signed Node
    // process. Production allows initial entry through signed Grok only.
    const program=`
      const fs=require('node:fs')
      for(const file of process.argv.slice(1)) {
        try{fs.accessSync(file,fs.constants.R_OK);process.exit(2)}
        catch(e){if(!['EPERM','EACCES'].includes(e.code))process.exit(3)}
      }
      const child=require('node:child_process').spawnSync('/usr/bin/true',[])
      if(!['EACCES','EPERM'].includes(child.error?.code))process.exit(4)
    `
    const policy=spec.args[1]+'\n(allow process-exec (require-all (literal '+JSON.stringify(node)+') (process-path "/usr/bin/sandbox-exec")))'
    const result=spawnSync('/usr/bin/sandbox-exec',['-p',policy,node,'-e',program,fixed,dummy],
      {cwd:spec.cwd,env:spec.env,timeout:8000,encoding:'utf8'})
    assert.equal(result.status,0,result.stderr?.slice(0,120))
  }finally{ipc.close()}
})
