import test from 'node:test'
import assert from 'node:assert/strict'
import {writeFileSync,readdirSync,symlinkSync,linkSync,chmodSync,unlinkSync} from 'node:fs'
import {join} from 'node:path'
import {fixture,blocked} from './provider-isolation-fixture.js'
import {checkedLoginURL,checkAccountStorage,codexIdentity} from '../../src/providers/login.js'
import {createNativeRoot,verifyNativePair,bindNativeRoot} from '../../src/providers/native-isolation.js'
import {hostSpec} from '../../src/providers/native-host.js'
import {Runtime} from '../../src/desk/runtime.js'
import {handle} from '../../src/desk/views.js'

function url(client='codex'){
  const u=new URL(client==='codex'?'https://auth.openai.com/oauth/authorize':'https://accounts.google.com/o/oauth2/auth')
  u.search=new URLSearchParams({client_id:'synthetic',response_type:'code',state:'synthetic-state',
    redirect_uri:'http://127.0.0.1:1455/auth/callback',code_challenge:'x'.repeat(43),code_challenge_method:'S256'})
  return u
}
test('独立登录仅接受官方授权地址、本机回调与唯一 PKCE 参数',()=>{
  const a=url()
  assert.equal(checkedLoginURL('codex',a.href),a.href)
  const b=url('gemini')
  b.searchParams.set('redirect_uri','http://localhost:61236/auth/callback')
  assert.equal(checkedLoginURL('gemini',b.href),b.href)
  assert.throws(()=>checkedLoginURL('codex',b.href))
  assert.throws(()=>checkedLoginURL('constructor',a.href))
  for(const mutate of [
    u=>u.host='other.invalid',u=>u.username='abc',u=>u.hash='fragment',u=>u.protocol='http:',
    u=>u.pathname='/other',u=>u.port=8000,u=>u.searchParams.set('redirect_uri','http://127.0.0.1:1455/not-callback'),
    u=>u.searchParams.set('redirect_uri','https://example.org/auth/callback'),
    u=>u.searchParams.append('redirect_uri','http://example.org:5566/auth/callback'),
    u=>u.searchParams.delete('state'),u=>u.searchParams.set('code_challenge_method','plain'),
    u=>u.searchParams.set('access_token','synthetic'),u=>u.searchParams.append('state','duplicate')
  ]){
    const v=url()
    mutate(v)
    assert.throws(()=>checkedLoginURL('codex',v.href),error=>!error.message.includes('synthetic') && !error.message.includes('http'))
  }
})
test('登录识别仅认可由官方管理的 ChatGPT 身份，拒绝 API 和无身份模式',()=>{
  assert.equal(codexIdentity({account:null}),null)
  assert.throws(()=>codexIdentity({account:{type:'apiKey'}}))
  assert.throws(()=>codexIdentity({account:{type:'chatgpt'}}))
  const sample=email=>codexIdentity({account:{type:'chatgpt',email}})
  assert.notEqual(sample('a@test.invalid'),sample('b@test.invalid'))
  assert.ok(!sample('a@test.invalid').includes('test'))
})
test('真实会话只能绑定同一区域内已登记的独立身份，不允许角色、客户端、环境互换',t=>{
  const scope=fixture(t,{project:'subscription',role:'account',client:'codex'})
  const account=createNativeRoot(scope)
  const actor=createNativeRoot({...scope,project:'P',role:'manager'})
  assert.throws(()=>verifyNativePair(account,actor),blocked)
  bindNativeRoot(account,'synthetic-registration')
  assert.doesNotThrow(()=>verifyNativePair(account,actor))
  for(const other of [createNativeRoot({...scope,client:'gemini'}),createNativeRoot({...scope,root:fixture(t).root}),
    createNativeRoot(scope),{...actor}]) assert.throws(()=>verifyNativePair(account,other),blocked)
  assert.throws(()=>verifyNativePair(actor,account),blocked)
  assert.throws(()=>hostSpec(account,actor,'login'))
  assert.throws(()=>hostSpec(account,actor,'arbitrary-command'))
})
test('不读取凭据内容，拒绝链接、共享、宽松权限或丢失的登录文件',t=>{
  const scope=fixture(t,{project:'subscription',role:'account',client:'codex'})
  const account=createNativeRoot(scope)
  const auth=join(account.config,'auth.json'), other=join(scope.root,'sample')
  const verify=()=>checkAccountStorage(account,{signed:true})
  assert.throws(verify)
  writeFileSync(other,'synthetic data',{mode:0o600})
  symlinkSync(other,auth)
  assert.throws(verify)
  unlinkSync(auth)
  linkSync(other,auth)
  assert.throws(verify)
  unlinkSync(auth)
  writeFileSync(auth,'synthetic data',{mode:0o600})
  assert.doesNotThrow(verify)
  chmodSync(auth,0o640)
  assert.throws(verify)
})
test('普通测试工作台不能连真实订阅，伪造或过期的命令不会启动客户端',async t=>{
  const {root}=fixture(t)
  const rt=new Runtime({root,practice:join(root,'practice'),subscriptions:'test'})
  t.after(()=>rt.close())
  const first=rt.catalog()
  assert.deepEqual(first.filter(item=>item.available).map(x=>x.id),['local'])
  for(const item of first.filter(i=>i.phase)){
    assert.equal(item.phase,'signedOut')
    const body={op:'subscription',client:item.id,revision:item.revision,action:'login'}
    await assert.rejects(handle(rt,body),/临时工作台/)
    await assert.rejects(rt.subscription({...body,revision:'stale'}))
    await assert.rejects(rt.subscription({...body,url:'https://example.invalid'}))
    await assert.rejects(rt.subscription({...body,action:'resume'}))
    await assert.rejects(rt.subscription({...body,action:'cancel'}))
    await assert.rejects(rt.subscription({...body,action:'logout'}))
    await assert.rejects(rt.subscription({...body,action:'reuse'}))
  }
  assert.ok(!readdirSync(root).includes('native'))
  assert.equal(rt.store.cursor(),0)
})
test('重启丢失官方登录目录时不可见、不可发送，不向其他目录回退',async t=>{
  const {root}=fixture(t)
  const config={root,practice:join(root,'practice'),subscriptions:'test'}
  let rt=new Runtime(config)
  rt.store.exec('INSERT INTO native_accounts VALUES(?,?,?,?,0)','codex','test','invalid','x')
  await rt.close()
  rt=new Runtime(config)
  t.after(()=>rt.close())
  await rt.subscriptions.ready()
  const item=rt.catalog().find(c=>c.id==='codex')
  assert.equal(item.available,false)
  assert.equal(item.phase,'failed')
  assert.equal(rt.subscriptions.generation('codex'),undefined)
  assert.throws(()=>rt.command({key:'test-unverified',op:'send',client:'codex',text:'test'}))
  assert.equal(rt.store.threads().length,0)
  assert.ok(!readdirSync(root).includes('native'))
})

import {desk} from './fixtures.js'
import {randomUUID} from 'node:crypto'
import {loginReason,loginMessage} from '../../src/providers/login.js'
test('只读练习的单次回执遇到取材、委派或二次调用请求时不增加消耗',async t=>{
  for(const answer of [{action:'inspect',search:'关键词'},{action:'plan',tasks:[]},{action:'edit',files:[]},'直接回答']) {
    const d=desk(t,()=>answer)
    const {thread}=d.command('practice',{client:'alpha'})
    const send={thread,client:'alpha',text:'口头练习',singleReply:true,key:randomUUID()}
    assert.throws(()=>d.command('send',send),/只读练习/)
    d.command('permission',{thread,permission:'read',collaborators:[]})
    const {batch}=d.command('send',send)
    assert.throws(()=>d.command('note',{thread,batch,text:'再来一条'}))
    const b=await d.rt.wait(batch)
    assert.equal(d.calls.length,1)
    assert.equal(d.command('send',send).replay,true)
    assert.equal(b.state,typeof answer==='string'?'done':'blocked')
    assert.deepEqual(b.tasks,[])
    assert.equal(d.rt.store.publication(batch),undefined)
  }
})
test('OAuth 错误仅传回原因类别，不传链接、邮件或令牌',()=>{
  for(const [msg,category] of [['lookup example.test: no such host','dns'],['TLS certificate failure','tls'],
    ['connection refused','connect'],['cannot save login','storage'],['callback failed','callback']]){
    const detail=msg+' https://example.test/?code=secret user@example.test'
    const loginCode=loginReason(detail)
    assert.equal(loginCode,category)
    assert.doesNotMatch(loginMessage({loginCode,message:detail}),/secret|example|https/)
  }
})

import {grokIdentity} from '../../src/providers/login.js'
import {grokVersion} from '../../src/providers/native-host.js'
test('Grok Build 登录只接受签名程序的固定交互模式、挑战值与返回目标',()=>{
  const url=new URL('https://cursor.com/loginDeepControl')
  url.search=new URLSearchParams({mode:'login',surface:'grok-build',redirectTarget:'cli',supportsSelectedTeamLogin:'true',
    challenge:'b'.repeat(43),uuid:randomUUID()})
  assert.equal(checkedLoginURL('grok',url.href),url.href)
  assert.throws(()=>checkedLoginURL('gemini',url.href))
  for(const change of [
    u=>u.hostname='cursor.com.invalid',u=>u.username='example',u=>u.hash='x',u=>u.protocol='http:',
    u=>u.searchParams.append('mode','login'),u=>u.searchParams.set('surface','other'),
    u=>u.searchParams.set('redirectTarget','desktop'),u=>u.searchParams.set('challenge','short'),
    u=>u.searchParams.set('uuid','none'),u=>u.searchParams.set('redirect_uri','https://example.test')
  ]){
    const invalid=new URL(url)
    change(invalid)
    assert.throws(()=>checkedLoginURL('grok',invalid.href),/未打开浏览器/)
  }
})
test('独立 Grok 身份只接受固定版本和明确的账号，不把身份原文存进登记表',()=>{
  const blank={cliVersion:grokVersion,latestStatus:'disabled',userEmail:null}
  assert.equal(grokIdentity(blank),null)
  const account={...blank,userEmail:'one@example.invalid'}
  assert.match(grokIdentity(account),/^[a-f0-9]{64}$/)
  assert.equal(grokIdentity(account),grokIdentity({...account,userEmail:'ONE@example.invalid'}))
  assert.notEqual(grokIdentity(account),grokIdentity({...account,userEmail:'two@example.invalid'}))
  for(const altered of [{cliVersion:'other'},{latestStatus:'enabled'},{userEmail:undefined},{userEmail:'unknown'}])
    assert.throws(()=>grokIdentity({...account,...altered}))
})
test('Grok 只检查独立的登录文件和索引，不接受跳转或共用目录',t=>{
  const account=createNativeRoot(fixture(t,{client:'grok',role:'account',project:'subscription'}))
  const signed=()=>checkAccountStorage(account,{signed:true})
  assert.throws(signed)
  writeFileSync(join(account.config,'auth.json'),'synthetic',{mode:0o600})
  assert.doesNotThrow(signed)
  symlinkSync(account.tmp,join(account.config,'sessions'))
  assert.throws(signed)
})

test('订阅面板区分独立登录与复用，按钮不携带目录或登录内容，停用不会请求登出',async()=>{
  const {createSubscriptions}=await import('../../web/desk/subscriptions.js')
  const codex={id:'codex',phase:'signedOut',canReuse:true,revision:'r1',name:'Codex'}
  const clients=()=>[codex,{id:'grok',phase:'signedOut',revision:'r2',name:'Grok'}]
  let html,refreshed=0
  const calls=[]
  const panel=createSubscriptions({clients,refresh:()=>refreshed++,
    api:(op,body)=>calls.push({op,...body}),showModal:(_kind,_label,body)=>{html=body}})
  await panel.act({dataset:{op:'subscriptions'}})
  assert.match(html,/用 ChatGPT 登录/)
  assert.equal(html.match(/data-op="subscription-reuse"/g).length,1)
  assert.equal(calls.length,0)
  await panel.act({dataset:{op:'subscription-reuse',id:'codex',revision:'stale'}})
  assert.equal(calls.length,0)
  await panel.act({dataset:{op:'subscription-reuse',id:'codex',revision:'r1'}})
  assert.deepEqual(calls,[{op:'subscription',client:'codex',action:'reuse',revision:'r1'}])
  Object.assign(codex,{available:true,temporary:true,phase:'connected',revision:'r3'})
  await panel.act({dataset:{op:'subscriptions'}})
  assert.match(html,/停用复用/)
  assert.doesNotMatch(html,/用 ChatGPT 登录/)
  await panel.act({dataset:{op:'subscription-pause',id:'codex',revision:'r3'}})
  assert.equal(calls.at(-1).action,'pause')
  assert.equal(refreshed,3)
})
