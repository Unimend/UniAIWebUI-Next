// Explicit Mac certification check. No runtime import, personal profile,
// default discovery, network, model methods or login flow. Only an exact,
// signed copy of this tested vendor build may enter the temporary sandbox.
import assert from 'node:assert/strict'
import test from 'node:test'
import {homedir} from 'node:os'
import {join,sep} from 'node:path'
import {lstatSync,realpathSync,readFileSync,readdirSync} from 'node:fs'
import {once} from 'node:events'
import {Peer} from '../../src/providers/peer.js'
import {execFileSync,spawnSync,spawn} from 'node:child_process'
import {sha} from '../../src/common.js'
import {createNativeRoot,nativeInvocation} from '../../src/providers/native-isolation.js'
import {fixture} from './provider-isolation-fixture.js'
import {offlineProfile} from './native-sandbox-fixture.js'

const expected='04122726aecd3b9da4511a490d336ef3357a3771a228763305dc5b279cf9d28e'
function confirmedProgram() {
  const binary=join(homedir(),'.local','bin','agy')
  assert.equal(process.platform,'darwin')
  const s=lstatSync(binary)
  assert.ok(s.isFile() && s.nlink===1 && !(s.mode&0o022) && realpathSync(binary)===binary)
  assert.equal(sha(readFileSync(binary)),expected,'此版签名程序尚未验收')
  execFileSync('/usr/bin/codesign',['--verify','--strict',
    '-R=anchor apple generic and certificate leaf[subject.OU] = "EQHXZ8M8AV" and identifier "cli"',binary],
    {stdio:'ignore',timeout:10000})
  return binary
}
function spec(binary,handle) {
  const profile=offlineProfile(handle,binary)
  assert.equal(handle.zone,'test')
  assert.equal(handle.client,'gemini')
  assert.ok(!profile.includes('allow mach-lookup') && !profile.includes('allow network'))
  const {cwd,env}=nativeInvocation(handle)
  for (const [key,value] of Object.entries(env))
    if (key!=='LANG') assert.ok(value.startsWith(handle.root+sep))
  return {cwd,env,args:['-p',profile,binary]}
}
function help(launch,args) {
  assert.ok([['acp','--help'],['login','--help'],['--help'],['--version']].some(a=>a.join('\n')===args.join('\n')))
  const {cwd,env}=launch
  const r=spawnSync('/usr/bin/sandbox-exec',[...launch.args,...args],{env,cwd,timeout:8000,encoding:'utf8'})
  assert.equal(r.status,0,'未能在独立断网环境启动 · '+(r.signal||r.error?.code||String(r.stderr).slice(0,190)))
  return r.stdout+'\n'+r.stderr
}

async function probe(launch) {
  const {args,cwd,env}=launch
  const child=spawn('/usr/bin/sandbox-exec',[...args,'acp','--log-file',join(env.TMPDIR,'probe.log')],
    {env,cwd,stdio:['pipe','pipe','pipe'],timeout:15000})
  const stopped=once(child,'close')
  const peer=new Peer(child)
  const methods=[]
  async function request(method,params) {
    assert.ok(['initialize','session/new'].includes(method))
    methods.push(method)
    return peer.rpc(method,params,5500)
  }
  try {
    const hello=await request('initialize',{protocolVersion:1,clientCapabilities:{},clientInfo:{name:'uniai-offline',version:'1'}})
    assert.equal(hello.protocolVersion,1)
    const caps=hello.agentCapabilities??{}
    const status=await request('session/new',{cwd,mcpServers:[]}).then(
      result=>result.sessionId?'created':'unknown',e=>{
        if (e.code===-32603 && /listen tcp: lookup localhost: no such host/.test(e.message)) return 'blocked-local-server'
        return e.clientStatus??'error-'+e.code
      })
    return {version:hello.protocolVersion,methods,status,load:!!caps.loadSession,
      resume:!!caps.sessionCapabilities?.resume,options:!!caps.sessionCapabilities?.options}
  } finally {
    peer.close()
    await stopped
  }
}
function loginCheck(launch) {
  const {cwd,env}=launch
  assert.match(help(launch,['login','--help']),/--status/)
  const r=spawnSync('/usr/bin/sandbox-exec',[...launch.args,'login','--status'],
    {cwd,env,timeout:5000,encoding:'utf8'})
  assert.equal(r.status,1,'空环境没有返回未登录，不得继续')
  assert.ok(/(?:not logged in|not signed in|not authenticated|no credentials|unauthenticated)/i.test(r.stdout+r.stderr),
    '未确认空环境登录状态')
}
test('Google 签名 CLI · 临时隔离环境查询 ACP 兼容性',async t=>{
  const binary=confirmedProgram()
  const scope=fixture(t)
  const handle=createNativeRoot(scope)
  const launch=spec(binary,handle)
  const cli=help(launch,['--help']),acp=help(launch,['acp','--help'])
  assert.match(acp,/acp/i)
  assert.equal(help(launch,['--version']).trim(),'1.6.3')
  loginCheck(launch)
  assert.match(cli,/--no-server/)
  const a=await probe(launch)
  assert.equal(a.status,'blocked-local-server','没有在预期的断网边界停下')
  const contents=readdirSync(handle.home,{recursive:true})
  assert.ok(contents.includes('.gemini/antigravity-cli'))
  assert.ok(!contents.some(name=>/cli-server\.json|oauth_creds|credentials\.json|sessions\//i.test(name)))
  const other=createNativeRoot({...scope,role:'review'})
  assert.notEqual(handle.home,other.home)
  assert.deepEqual(readdirSync(other.home),[])
  loginCheck(spec(binary,other))
  const b=await probe(spec(binary,other))
  assert.deepEqual(a,b)
  assert.deepEqual(a,await probe(launch))
  loginCheck(launch)
  console.log('Google CLI 1.6.3 · 两个独立空目录及一次重启 · 未登录 · ACP 握手成功 · session/new 因本机断网限制被阻止 · 模型请求 0')
})
