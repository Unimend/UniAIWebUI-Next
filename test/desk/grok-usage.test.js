import test from 'node:test'
import assert from 'node:assert/strict'
import {existsSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {fixture,blocked} from './provider-isolation-fixture.js'
import {createNativeRoot,bindNativeRoot,withGrokStatusRoot,verifyNativePair} from '../../src/providers/native-isolation.js'
import {grokUsageSummary} from '../../src/providers/grok-usage.js'
import {createSubscriptions,usageLabel} from '../../web/desk/subscriptions.js'

test('套餐信息只回传可见字段，超额计费、未知和零余量分开呈现',()=>{
  const example={status:'ok',usedPercent:12.51,period:'weekly',resetsAt:'2026-12-31T18:00:00Z',
    plan:'private-name',email:'secret@example.invalid',payAsYouGo:{mode:'unlimited',usedCents:99991}}
  const out=grokUsageSummary(example)
  assert.deepEqual(out,{remaining:87.49,period:'weekly',resetsAt:Date.parse(example.resetsAt),metered:'unlimited',managed:false})
  assert.match(usageLabel(out),/本周剩余 87.49%.*重置.*未设上限/)
  for (const flag of ['disabled','limited','unlimited','noPersonalLimit']){
    const result=grokUsageSummary({...example,usedPercent:100,payAsYouGo:{mode:flag}})
    assert.equal(result.remaining,0)
    assert.equal(result.metered,flag)
  }
  for (const fields of [{partialFailure:'not returned'},{usedPercent:null},{usedPercent:101},{usedPercent:-1},
    {usedPercent:'80'},{status:'apiKey'},{status:'modelEndpoint'},{status:'selfMetered'}]){
    const value=grokUsageSummary({...example,...fields})
    assert.equal(value.remaining,null)
    assert.match(usageLabel(value),/余量暂不可用/)
    assert.doesNotMatch(JSON.stringify(value),/99991|secret|private|example/)
  }
  assert.match(usageLabel(grokUsageSummary({status:'managedByTeam'})),/团队管理/)
  assert.equal(grokUsageSummary({...example,period:'secret',payAsYouGo:{mode:'secret'}}).metered,'unknown')
  assert.match(usageLabel(grokUsageSummary(null)),/状态未知/)
})
test('状态查询只分配未绑定的临时角色，完成、失败与伪造归属都不会动对话或登录', async t=>{
  const scope=fixture(t,{client:'grok',project:'subscription',role:'account'})
  const account=createNativeRoot(scope)
  await assert.rejects(withGrokStatusRoot(account,()=>{}),blocked)
  bindNativeRoot(account,'fake-owner')
  const role=createNativeRoot({...scope,project:'shared',role:'manager'})
  bindNativeRoot(role,'fake-session')
  const original=join(role.config,'sample')
  writeFileSync(original,'synthetic')
  let path
  for(const fails of [true,false]){
    const job=withGrokStatusRoot(account,async profile=>{
      verifyNativePair(account,profile)
      assert.notEqual(profile.root,path)
      path=profile.root
      assert.ok(existsSync(path))
      if (fails)throw Error('simulated')
      return true
    })
    if(fails)await assert.rejects(job,/simulated/)
    else assert.equal(await job,true)
    assert.ok(!existsSync(path))
    assert.ok(existsSync(original))
    verifyNativePair(account,role)
  }
  for(const target of [{...account},role])await assert.rejects(withGrokStatusRoot(target,()=>{}),blocked)
  await assert.rejects(withGrokStatusRoot(account,profile=>{
    path=profile.root
    bindNativeRoot(profile,'cannot-delete-binding')
  }),blocked)
  assert.ok(existsSync(path))
})

test('订阅面板手动查余量，可防重复和过期展示，切换授权后不复用旧结果', async t=>{
  const before=globalThis.document
  t.after(()=>{globalThis.document=before})
  const dialog={open:false,dataset:{}}
  const dom={accounts:{querySelector:()=>({})},modal:dialog,'dialog-error':{},'dialog-content':{innerHTML:''}}
  globalThis.document={getElementById:key=>dom[key]}
  const state=[{id:'grok',phase:'connected',available:true,name:'Grok',revision:'a'},
    {id:'gemini',phase:'connected',available:true,name:'Gemini',revision:'b'}]
  const ui=()=>dom['dialog-content'].innerHTML
  const rpc=[]
  const work=createSubscriptions({clients:()=>state,refresh:()=>{},api:(op,data)=>{
    const pending=Promise.withResolvers()
    rpc.push({op,data,pending})
    return pending.promise
  },showModal:(kind,title,html)=>{dialog.open=true;dialog.dataset.kind=kind;dom['dialog-content'].innerHTML=html}})
  await work.act({dataset:{op:'subscriptions'}})
  assert.equal(rpc.length,0)
  assert.equal(ui().match(/查余量/g)?.length,1)
  const click=()=>work.act({dataset:{op:'subscription-usage',id:'grok',revision:state[0].revision}})
  const first=click()
  await click()
  assert.match(ui(),/正在查询/)
  assert.equal(rpc.length,1)
  assert.equal(rpc[0].op,'subscription')
  assert.deepEqual(rpc[0].data,{client:'grok',action:'usage',revision:'a'})
  state[0].revision='c'
  work.sync()
  rpc[0].pending.resolve({metered:'unlimited',remaining:91})
  await first
  assert.doesNotMatch(ui(),/91%|未设上限/)
  const next=click()
  rpc[1].pending.resolve({remaining:50,period:'monthly',metered:'disabled'})
  await next
  assert.match(ui(),/本月剩余 50%.*计费已关闭/)
  await work.act({dataset:{op:'subscriptions'}})
  assert.doesNotMatch(ui(),/50%/)
  assert.equal(rpc.length,2)
})
