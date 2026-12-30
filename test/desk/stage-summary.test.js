import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,realpathSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {sha} from '../../src/common.js'
import {Ledger,uuid} from '../../src/desk/ledger.js'
import {initSummaries,summaryState,summaryJob,activeSummary,startSummary,runSummary,recoverSummaries} from '../../src/desk/stage-summary.js'

const sourceRow=number=>({
  id:uuid(),number,input:'需求['+number+']',answer:'已确认第'+number+'轮',
  notes:number===37?['背景改为蓝色','保留未决事项']:[],source:[number*2,number*2+1],hash:sha('row'+number)
})
const part=prompt=>JSON.parse(prompt.split('\n新增材料\n').at(-1))
const reply=text=>({text,model:'synthetic',tokens:17,cached:2,input:14,output:3,ms:70})

function fixture(t,size=100) {
  const root=mkdtempSync(join(realpathSync(tmpdir()),'uniai-summary-'))
  let store=new Ledger(root)
  t.after(()=>{ store.close(); rmSync(root,{recursive:true,force:true}) })
  const thread={id:uuid(),manager:uuid(),epoch:1,client:'alpha',collaborators:['beta'],permission:'read',memory:[]}
  store.saveThread(thread)
  store.bind(thread.id,'manager','alpha',{id:uuid(),cursor:7})
  initSummaries(store)
  initSummaries(store)
  const scope={key:uuid(),background:'已授权的交接背景',rows:Array.from({length:size},(_,i)=>sourceRow(i+1))}
  const state=()=>summaryState(store,thread,scope)
  const start=(args={})=>startSummary(store,thread,scope,{id:uuid(),client:thread.client,digest:state().plan.digest,...args})
  const run=(job,ask,signal)=>runSummary(store,thread,scope,job,{ask,signal,current:()=>({thread,scope})})
  return {root,get store(){return store},thread,scope,state,start,run,
    detail:id=>summaryJob(store,thread,id),
    restart(){store.close();store=new Ledger(root);initSummaries(store);return recoverSummaries(store)}
  }
}

test('100 → 130 轮只增量归纳 81–110，切换客户端沿用同一已确认前缀，不污染原生会话',async t=>{
  const f=fixture(t), {thread,scope}=f
  const binding=f.store.session(thread.id,'manager','alpha')
  const before=f.store.thread(thread.id)
  const first=f.state()
  assert.equal(first.latest,null)
  assert.deepEqual([first.plan.from,first.plan.to,first.plan.pending,first.plan.recent,first.plan.parts],[1,80,80,20,1])
  assert.ok(first.plan.estimatedInput>0)
  assert.doesNotMatch(JSON.stringify(first),/需求\[|蓝色|交接背景/)
  const key=uuid(),body={op:'stage-summary',digest:first.plan.digest}
  const send=()=>f.store.command(key,body,()=>({job:f.start({digest:body.digest})}))
  const {job}=send()
  assert.equal(send().replay,true)
  assert.equal(activeSummary(f.store,thread.id).id,job.id)
  const result=await f.run(job,(prompt,index)=>{
    assert.equal(index,1)
    assert.match(prompt,/禁止使用工具/)
    assert.match(part(prompt),/交接背景.*背景改为蓝色.*保留未决事项.*需求\[80\]/s)
    assert.doesNotMatch(part(prompt),/需求\[81\]/)
    return reply('第一版摘要')
  })
  assert.equal(result.state,'done',result.error)
  assert.equal(result.completed,1)
  assert.equal(f.state().plan.pending,0)
  assert.throws(()=>f.start(),/增量/)
  assert.equal(send().replay,true)
  assert.deepEqual(f.store.thread(thread.id),before)
  assert.deepEqual(f.store.session(thread.id,'manager','alpha'),binding)
  assert.equal(f.store.one('SELECT count(*) n FROM original').n,0)
  assert.equal(f.store.one('SELECT count(*) n FROM batches').n,0)
  assert.equal(f.restart(),0)
  thread.client='beta'
  f.store.saveThread(thread)
  for(let i=101;i<=130;i++) scope.rows.push(sourceRow(i))
  const second=f.state()
  assert.equal(second.latest.id,job.id)
  assert.equal(second.latest.native,false)
  assert.deepEqual([second.plan.from,second.plan.to,second.plan.pending,second.plan.recent],[81,110,30,20])
  const next=f.start()
  const finished=await f.run(next,prompt=>{
    assert.match(prompt,/第一版摘要/)
    assert.match(part(prompt),/需求\[81\].*需求\[110\]/s)
    assert.doesNotMatch(prompt,/需求\[(37|80|111)\]|蓝色|已授权的交接背景/)
    return reply('第二版摘要')
  })
  assert.equal(finished.state,'done',finished.error)
  const {latest,usage,jobs}=f.state()
  assert.deepEqual([latest.version,latest.parent,latest.covered,latest.through,latest.client],[2,job.id,110,110,'beta'])
  assert.deepEqual(usage,{calls:2,knownTokens:34,tokens:34,unknownUsage:0,cached:4,input:28,output:6,ms:140})
  assert.equal(jobs.length,2)
  assert.doesNotMatch(JSON.stringify(jobs),/需求\[|第一版摘要|第二版摘要/)
  assert.equal(f.detail(next.id).steps[0].text,'第二版摘要')
  const events=f.store.events(thread.id,0)
  assert.ok(events.every(e=>e.kind.startsWith('summary-') && e.batch===null))
  assert.equal(events.filter(e=>e.kind==='summary-done').length,2)
  assert.doesNotMatch(JSON.stringify(events),/摘要|蓝色|需求|背景/)
  const reader=new Ledger(f.root,{readOnly:true})
  try {assert.deepEqual(summaryState(reader,thread,scope),f.state())} finally {reader.close()}
})

test('回退到仍匹配的连续前缀，修改指纹、补话、原文编号、继承文本或授权范围不得复活旧版本',async t=>{
  const f=fixture(t),{scope}=f
  const a=f.start()
  await f.run(a,()=>reply('已覆盖的旧决定'))
  for(let i=101;i<=130;i++) scope.rows.push(sourceRow(i))
  await f.run(f.start(),()=>reply('第二版'))
  scope.rows[120].input='未覆盖的联络内容'
  assert.equal(f.state().latest.version,2)
  scope.rows[90].answer='更正后的确认答复'
  assert.equal(f.state().latest.id,a.id)
  for(const field of ['hash','notes','source','answer']) {
    const r=scope.rows[37],old=r[field]
    r[field]=field==='notes'?['决定撤回']:field==='source'?[999]:'已变化'
    assert.equal(f.state().latest,null)
    r[field]=old
  }
  scope.background='只继承这一句'
  assert.equal(f.state().latest,null)
  scope.key=uuid()
  scope.rows=[sourceRow(133),sourceRow(149),sourceRow(153)]
  scope.rows[0].input='可见前缀🪼\0不可见尾部'
  assert.equal(f.state().jobs.length,0)
  const job=f.start()
  assert.deepEqual([job.from,job.to,job.pending,job.recent],[133,149,2,1])
  const next=await f.run(job,prompt=>{
    assert.match(part(prompt),/只继承这一句.*可见前缀🪼.*第 149 轮/s)
    assert.doesNotMatch(prompt,/不可见尾部|第二版|旧决定|已授权的交接背景|需求\[153\]/)
    return reply('授权域内的新摘要')
  })
  assert.equal(next.state,'done',next.error)
  assert.deepEqual([f.state().latest.version,f.state().latest.covered,f.state().latest.through],[1,2,149])
  assert.equal(f.state().usage.calls,3)
})

test('Unicode 和转义长文跨批无损，按序串联回复，最后一批完成前不提交覆盖',async t=>{
  const f=fixture(t,1)
  const long='开头'+'甲🪼'.repeat(10500)+'中间'+'\n"\\'.repeat(7500)+'尾部'
  f.scope.rows[0].input=long
  const job=f.start()
  assert.ok(job.parts>=4)
  const pieces=[]
  const result=await f.run(job,(prompt,index)=>{
    assert.equal(index,pieces.length+1)
    assert.ok(prompt.length<=36000 && prompt.isWellFormed())
    if (index>1) assert.ok(prompt.includes('合并'+(index-1)))
    assert.equal(f.state().latest,null)
    const pending=f.detail(job.id)
    assert.equal(pending.completed,index-1)
    assert.equal(pending.steps.at(-1).prompt,prompt)
    assert.equal(pending.steps.at(-1).text,null)
    pieces.push(part(prompt))
    return {...reply('合并'+index),tokens:index===2?null:17}
  })
  assert.equal(result.state,'done',result.error)
  assert.equal(result.completed,job.parts)
  assert.ok(pieces.join('').includes(long))
  assert.equal(f.state().latest.covered,1)
  assert.equal(f.state().latest.text,'合并'+job.parts)
  assert.equal(result.usage.tokens,null)
  assert.equal(result.usage.knownTokens,17*(job.parts-1))
  assert.equal(result.usage.unknownUsage,1)
  assert.equal(f.state().usage.tokens,null)
})

test('中间批失败后保留旧版、实际提示与回复及已消耗用量，过期报价和任务重放不会追加调用',async t=>{
  const f=fixture(t,1)
  await f.run(f.start(),()=>reply('唯一生效版本'))
  const saved=f.state().latest
  f.scope.rows.push({...sourceRow(2),answer:'长文'.repeat(12000)})
  const job=f.start()
  let calls=0
  const ask=()=>{
    if (++calls===1) return reply('未完成的半份')
    throw Object.assign(new Error('合成中断'),{usage:{tokens:3},text:'未确认的第二部分'})
  }
  const result=await f.run(job,ask)
  assert.equal(result.state,'failed')
  assert.equal(result.completed,1)
  assert.equal(result.usage.tokens,20)
  assert.equal(f.state().usage.tokens,37)
  assert.deepEqual(f.state().latest,saved)
  assert.equal(f.detail(job.id).steps.at(-1).text,'未确认的第二部分')
  assert.match(f.detail(job.id).steps.at(-1).prompt,/未完成的半份/)
  assert.throws(()=>f.start({digest:job.digest}),/已变化/)
  assert.equal((await f.run(job,ask)).state,'failed')
  assert.equal(calls,2)
  assert.equal(activeSummary(f.store,f.thread.id),null)
})

test('拒绝空白、超长、未完成、工具请求与无效文本，原始回复仍可核对',async t=>{
  const f=fixture(t,1)
  for (const result of [
    {text:' '},{text:'字'.repeat(1801)},{text:'半份',truncated:true},{text:'半份',done:false},
    {text:'未完',finishReason:'length'},{text:'未完',finish_reason:'MAX_TOKENS'},{text:'工具执行',toolCalls:[{}]},
    {text:'处理中',phase:'commentary'},{text:'部分输出',status:'incomplete'},
    {text:'工具请求',stopReason:'tool_use'},{text:'工具',tool_calls:[{}]},
    {text:'\x60\x60\x60json\n{"action":"inspect"}\n\x60\x60\x60'},{text:'文本\0隐藏'},{text:'孤立\ud800'}
  ]) {
    const job=f.start()
    const rec=await f.run(job,()=>result)
    assert.equal(rec.state,'failed')
    assert.equal(rec.usage.unknownUsage,1)
    assert.equal(f.detail(job.id).steps[0].text,result.text)
    assert.equal(f.state().latest,null)
  }
  assert.equal(f.state().jobs.length,12)
  assert.equal(f.state().usage.unknownUsage,14)
})

test('并发只认领取者，生成时授权材料变化则不再开新批，两次确认不能跨项目读取原文',async t=>{
  const f=fixture(t,1)
  f.scope.rows[0].answer='完整答复'.repeat(6000)
  const stale=f.state().plan.digest
  f.scope.rows[0].notes.push('新限制')
  assert.throws(()=>f.start({digest:stale}),/已变化/)
  const job=f.start(),answer=Promise.withResolvers()
  let calls=0
  const ask=()=>{calls++; return answer.promise}
  const running=f.run(job,ask)
  assert.equal((await f.run(job,ask)).state,'running')
  assert.equal(calls,1)
  assert.throws(()=>f.start(),/进行中/)
  assert.throws(()=>summaryJob(f.store,{id:uuid()},job.id),/不属于/)
  f.scope.key=uuid()
  answer.resolve(reply('原范围的半份结果'))
  const result=await running
  assert.equal(result.state,'failed')
  assert.equal(result.usage.tokens,17)
  assert.equal(calls,1)
  assert.equal(f.state().latest,null)
  assert.equal(f.state().jobs.length,0)
})

test('取消、重启及迟到的回复不能推进覆盖，已知用量仍然记在本次任务',async t=>{
  const f=fixture(t,1)
  const controller=new AbortController()
  controller.abort()
  const queued=f.start()
  assert.equal((await f.run(queued,()=>assert.fail('取消后不得调用'),controller.signal)).state,'stopped')
  assert.equal(f.detail(queued.id).usage.calls,0)
  const next=f.start(),cancel=new AbortController()
  const stopped=await f.run(next,()=>{cancel.abort();return reply('停止后答复')},cancel.signal)
  assert.equal(stopped.state,'stopped')
  assert.equal(stopped.usage.tokens,17)
  assert.equal(f.state().latest,null)
  const waiting=f.start()
  assert.equal(f.restart(),1)
  assert.equal(f.restart(),0)
  assert.equal(f.detail(waiting.id).state,'interrupted')
  const sent=f.start(),response=Promise.withResolvers()
  const running=f.run(sent,()=>response.promise)
  assert.equal(recoverSummaries(f.store),1)
  assert.equal(recoverSummaries(f.store),0)
  assert.equal(f.detail(sent.id).usage.unknownUsage,1)
  response.resolve(reply('晚到结果'))
  const late=await running
  assert.equal(late.state,'interrupted')
  assert.equal(late.usage.tokens,17)
  assert.equal(f.detail(sent.id).steps[0].text,'晚到结果')
  assert.equal(f.state().latest,null)
  assert.equal(f.store.events(f.thread.id,0).filter(e=>e.kind==='summary-interrupted').length,2)
})

test('事务最终提交失败时回滚新版本，保留独立落账的原始回复与费用',async t=>{
  const f=fixture(t,1)
  const job=f.start()
  f.store.db.exec("CREATE TRIGGER fail_version BEFORE INSERT ON stage_summary_versions BEGIN SELECT RAISE(ABORT,'合成写入失败'); END;")
  const result=await f.run(job,()=>reply('尚未生效'))
  assert.equal(result.state,'failed')
  assert.equal(result.usage.tokens,17)
  assert.equal(f.detail(job.id).steps[0].text,'尚未生效')
  assert.equal(f.state().latest,null)
  assert.equal(f.store.events(f.thread.id,0).filter(e=>e.kind==='summary-done').length,0)
})

test('无确认问答时不接单，范围重复或失序时拒绝计划，任期变化前的报价不可用',async t=>{
  const f=fixture(t,0)
  assert.deepEqual([f.state().plan.parts,f.state().plan.from,f.state().plan.to],[0,null,null])
  assert.throws(()=>f.start(),/没有可增量/)
  f.scope.rows.push(sourceRow(2),sourceRow(2))
  assert.throws(()=>f.state(),/轮次/)
  f.scope.rows.pop()
  const ref=f.start()
  f.thread.epoch++
  f.store.saveThread(f.thread)
  let calls=0
  const result=await f.run(ref,()=>{calls++;return reply('无效')})
  assert.equal(result.state,'failed')
  assert.equal(calls,0)
  assert.equal(f.state().latest,null)
})

test('原有存档只读打开时不建表，初始化后仅在明确请求时派发',async t=>{
  const root=mkdtempSync(join(realpathSync(tmpdir()),'uniai-summary-reader-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const thread={id:uuid(),manager:uuid(),epoch:1,client:'alpha'}
  const scope={key:'known',rows:[sourceRow(5)]}
  const store=new Ledger(root)
  store.saveThread(thread)
  store.close()
  const reader=new Ledger(root,{readOnly:true})
  let quote
  try {
    const state=summaryState(reader,thread,scope)
    assert.equal(state.latest,null)
    assert.equal(state.plan.pending,1)
    assert.equal(state.usage.calls,0)
    assert.equal(activeSummary(reader,thread.id),null)
    assert.equal(reader.one("SELECT count(*) n FROM sqlite_master WHERE name LIKE 'stage_%'").n,0)
    quote=state.plan.digest
  } finally {reader.close()}
  const writable=new Ledger(root)
  try {
    initSummaries(writable)
    assert.equal(recoverSummaries(writable),0)
    assert.equal(summaryState(writable,thread,scope).plan.digest,quote)
    const job=startSummary(writable,thread,scope,{id:uuid(),client:'alpha',digest:quote})
    assert.equal(job.steps.length,0)
    const result=await runSummary(writable,thread,scope,job,{ask:()=>reply('第一版')})
    assert.equal(result.state,'done',result.error)
  } finally {writable.close()}
})

test('最后一批完成时重新核对原文，即使已返回文字和部分用量也不能写入过期摘要',async t=>{
  const f=fixture(t,1)
  const job=f.start()
  const result=await f.run(job,()=>{
    f.scope.rows[0].notes.push('最后补充')
    return {text:'旧条件下的答案',usage:{tokens:9,input:6},ms:200,output:3}
  })
  assert.equal(result.state,'failed')
  assert.deepEqual(result.usage,{calls:1,knownTokens:9,tokens:9,unknownUsage:0,input:6,output:3,cached:null,ms:200})
  assert.equal(f.detail(job.id).steps[0].text,'旧条件下的答案')
  assert.equal(f.state().latest,null)
  const updated=await f.run(f.start(),prompt=>{
    assert.match(prompt,/最后补充/)
    assert.doesNotMatch(prompt,/旧条件下的答案/)
    return reply('纠正后')
  })
  assert.equal(updated.state,'done')
  assert.equal(f.state().latest.version,1)
})

test('仅允许携带阶段摘要后沿用该版本及后继，无法核实时不能改为重发旧问答',async t=>{
  const f=fixture(t),{thread,scope}=f
  await f.run(f.start(),()=>reply('允许携带的唯一前缀'))
  const {id,covered,through}=f.state().latest
  thread.access=scope.access={key:scope.key,checkpoint:{id,covered,through}}
  f.store.saveThread(thread)
  for (let i=101;i<=130;i++) scope.rows.push(sourceRow(i))
  const next=await f.run(f.start(),prompt=>{
    assert.match(prompt,/允许携带的唯一前缀/)
    assert.doesNotMatch(prompt,/需求\[80\]/)
    return reply('继承成功')
  })
  assert.equal(next.state,'done',next.error)
  assert.equal(f.state().latest.parent,id)
  scope.access.checkpoint.id=uuid()
  f.store.saveThread(thread)
  assert.equal(f.state().latest,null)
  assert.match(f.state().plan.blocked,/未展开旧原文/)
  assert.throws(()=>f.start(),/未展开旧原文/)
  scope.access.checkpoint.id=id
  f.store.saveThread(thread)
  scope.rows[0].answer='旧答复已被更正'
  assert.equal(f.state().plan.parts,0)
  assert.throws(()=>f.start(),/未展开旧原文/)
})
