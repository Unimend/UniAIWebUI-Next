import test from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {desk,barrier} from './fixtures.js'
import {handle} from '../../src/desk/views.js'
import {transcript} from '../../src/desk/transcript.js'

const preview=(d,thread,client,text,range='auto')=>handle(d.rt,{op:'handoff-preview',thread,client,text,range})
const quote=(v,edited)=>({range:v.range,digest:v.digest,...(edited===undefined?{}:{edited})})
const wire=c=>JSON.parse(c.input.split('\n').at(-1))
const clients=d=>{d.rt.catalog=()=>['gemini','codex','grok'].map(id=>({id,available:true}))}
async function rounds(d,thread,client,from,to) {
  for (let i=from;i<=to;i++) {
    const b=await d.send(thread,'问题 '+i,client)
    assert.equal(b.state,'done',i+' '+b.error)
  }
}
const answer=({data})=>'答复 '+data.request.split(' ').at(-1)
const stages=(d,thread)=>handle(d.rt,{op:'summary-state',thread})
async function summarize(d,thread,client,params={}) {
  const {plan}=await stages(d,thread)
  const command={thread,client,digest:plan.digest,key:randomUUID(),...params}
  const result=d.command('stage-summary',command)
  assert.deepEqual(d.command('stage-summary',command),{...result,replay:true})
  return d.rt.waitSummary(thread,result.job)
}

test('1–10 Gemini、11–12 Codex、13 Gemini 仅补 11–12，预览与实际原文逐字相同，取消无副作用',async t=>{
  const d=desk(t,answer)
  clients(d)
  const thread=d.project('gemini')
  await rounds(d,thread,'gemini',1,10)
  const original=d.store.session(thread,'manager','gemini')
  assert.equal(new Set(d.calls.map(c=>c.id)).size,1)
  assert.ok(d.calls.every(c=>!wire(c).handoff))
  const cursor=d.store.cursor()
  const request={thread,client:'codex',text:'问题 11'}
  const next=await preview(d,thread,'codex',request.text)
  assert.deepEqual(next.rounds,[{from:1,to:10}])
  assert.deepEqual(next.missing,[])
  assert.equal(next.mode,'transfer')
  assert.throws(()=>d.command('send',request),/预览/)
  assert.throws(()=>d.command('send',{...request,text:'已改变',handoff:quote(next)}),/重新确认/)
  assert.equal(d.store.cursor(),cursor)
  assert.equal(d.calls.length,10)
  assert.equal(d.store.session(thread,'manager','codex'),undefined)
  const key=randomUUID()
  const sent=d.command('send',{...request,key,handoff:quote(next)})
  assert.deepEqual(d.command('send',{...request,key,handoff:quote(next)}),{...sent,replay:true})
  assert.equal((await d.rt.wait(sent.batch)).state,'done')
  assert.deepEqual(wire(d.calls.at(-1)).handoff,{type:'项目交接',text:next.text})
  await rounds(d,thread,'codex',12,12)
  assert.equal(wire(d.calls.at(-1)).handoff,undefined)
  await d.restart()
  clients(d)
  const back=await preview(d,thread,'gemini','问题 13')
  assert.equal(back.mode,'return',back.reason)
  assert.deepEqual(back.rounds,[{from:11,to:12}])
  assert.doesNotMatch(back.text,/第 10 轮|问题 13|第 1 轮/)
  assert.match(back.text,/问题 11.*答复 11.*问题 12.*答复 12/s)
  assert.throws(()=>d.command('send',{thread,client:'gemini',text:'问题 13',handoff:quote(back,'改写')}),/重新交接/)
  const done=await d.send(thread,'问题 13','gemini')
  assert.equal(done.state,'done',done.error)
  assert.equal(d.calls.at(-1).id,original.id)
  assert.deepEqual(wire(d.calls.at(-1)).handoff,{type:'补充缺口',text:back.text})
  assert.equal(wire(d.calls.at(-1)).request,'问题 13')
  const result=await handle(d.rt,{op:'handoff-receipt',thread,batch:done.id})
  assert.equal(result.text,back.text)
  assert.equal(result.status,'accepted')
  assert.equal(d.calls.length,13)
  assert.equal((await stages(d,thread)).usage.calls,0)
})

test('预览绑定权限、记忆、原文和模型，过期确认不会启动客户端',async t=>{
  const d=desk(t,answer)
  const thread=d.project()
  const first=await d.send(thread,'问题 1')
  const args={thread,client:'beta',text:'新的问题'}
  const stale=view=>assert.throws(()=>d.command('send',{...args,handoff:quote(view)}),/重新确认/)
  let view=d.rt.preview(args)
  d.command('permission',{thread,permission:'read',collaborators:[]})
  stale(view)
  view=d.rt.preview(args)
  d.command('memory-edit',{thread,version:0,action:'add',kind:'decision',topic:'主题',text:'深色'})
  stale(view)
  view=d.rt.preview(args)
  assert.throws(()=>d.command('send',{...args,model:'model-b',handoff:quote(view)}),/重新确认/)
  d.store.exec('UPDATE original SET output=? WHERE id=?','答复已变化',first.answer)
  stale(view)
  assert.equal(d.calls.length,1)
  assert.equal(d.store.batches(thread).length,1)
})

test('主动删减后只交接确认文本。自动取材、主动检索、切回和后续阶段摘要均不能恢复排除内容',async t=>{
  let hidden
  const d=desk(t,({step,data})=>{
    if (step==='stage-summary') return '当前任务制作黑色标题'
    if (data.request==='问题 1') return {answer:'原始答复包含兰亭',memory:'兰亭项目事实'}
    if (data.request==='查找') return {action:'inspect',memory:true,search:'兰亭'}
    if (data.request==='查记录') return {action:'inspect',record:hidden}
    return '黑色标题'
  })
  const thread=d.project()
  const first=await d.send(thread,'问题 1')
  hidden=first.answer
  const initial=d.calls.at(-1).id
  const req={thread,client:'beta',text:'查找'}
  const before=d.rt.preview(req)
  assert.match(before.text,/兰亭/)
  const chosen='只带一句，保留黑色标题'
  const accepted=d.command('send',{...req,handoff:quote(before,chosen)})
  assert.equal((await d.rt.wait(accepted.batch)).state,'done')
  assert.deepEqual(wire(d.calls[1]).handoff,{type:'项目交接',text:chosen})
  assert.deepEqual(wire(d.calls[2]).history,[])
  assert.deepEqual(wire(d.calls[2]).memory,[])
  assert.doesNotMatch(d.calls.slice(1).map(c=>c.input).join(''),/兰亭/)
  assert.equal((await d.send(thread,'查记录','beta')).state,'blocked')
  const back=await preview(d,thread,'alpha','问题 3')
  assert.equal(back.mode,'renew')
  assert.match(back.text,/保留黑色标题/)
  assert.doesNotMatch(back.text,/兰亭|查记录/)
  await d.send(thread,'问题 3')
  assert.notEqual(d.calls.at(-1).id,initial)
  await rounds(d,thread,'alpha',4,9)
  const job=await summarize(d,thread,'alpha')
  assert.equal(job.state,'done',job.error)
  assert.doesNotMatch(job.steps[0].prompt,/兰亭/)
  assert.match(job.steps[0].prompt,/保留黑色标题/)
  assert.match((await handle(d.rt,{op:'record',thread,id:hidden})).output,/兰亭/)
})

test('离开 50 轮的短问答完整补发，若连续证明变化不能仅凭 ID、游标接回',async t=>{
  const d=desk(t,answer)
  const thread=d.project()
  const one=await d.send(thread,'问题 1')
  await rounds(d,thread,'beta',2,51)
  const back=await preview(d,thread,'alpha','问题 52')
  assert.equal(back.mode,'return',back.reason)
  assert.deepEqual(back.rounds,[{from:2,to:51}])
  assert.equal(back.refs.length,50)
  const old=d.store.session(thread,'manager','alpha')
  d.store.bind(thread,'manager','alpha',{...old,grants:[99]})
  assert.equal((await preview(d,thread,'alpha','问题 52')).mode,'renew')
  d.store.bind(thread,'manager','alpha',old)
  d.store.exec("DELETE FROM journal WHERE batch=? AND kind='context-sealed'",one.id)
  const interrupted=await preview(d,thread,'alpha','问题 52')
  assert.equal(interrupted.mode,'renew')
  assert.match(interrupted.reason,/核验/)
  assert.throws(()=>d.command('send',{thread,text:'问题 52',client:'alpha',handoff:quote(back)}))
})

test('100 → 130 轮只增量整理 81–110。长期决定保留在原项目，按需检索',async t=>{
  const d=desk(t,c=>c.step==='stage-summary'?'阶段进展已汇总，首选深色。':answer(c))
  const thread=d.project()
  await rounds(d,thread,'alpha',1,37)
  const add=(kind,topic,text)=>d.command('memory-edit',{thread,kind,topic,text,action:'add',version:d.store.thread(thread).memory.length})
  add('decision','页面色彩','永久采用青黑背景')
  await rounds(d,thread,'alpha',38,100)
  for (let i=0;i<18;i++) add('fact','资料 '+i,'内容 '+i)
  const first=await preview(d,thread,'beta','接着做')
  assert.ok(first.missing.length)
  assert.doesNotMatch(first.text,/永久采用青黑背景/)
  assert.equal(first.summary.plan.to,80)
  const old=d.store.session(thread,'manager','alpha')
  const job=await summarize(d,thread,'alpha')
  assert.equal(job.state,'done',job.error)
  assert.equal(job.usage.tokens,17)
  assert.match(job.steps[0].prompt,/第 37 轮/)
  assert.doesNotMatch(job.steps[0].prompt,/第 81 轮/)
  assert.deepEqual(d.store.session(thread,'manager','alpha'),old)
  await d.restart()
  await rounds(d,thread,'alpha',101,130)
  const update=await summarize(d,thread,'alpha')
  assert.equal(update.state,'done',update.error)
  assert.equal(update.from,81)
  assert.equal(update.to,110)
  assert.match(update.steps[0].prompt,/阶段进展已汇总/)
  assert.doesNotMatch(update.steps[0].prompt,/第 (37|80|111) 轮/)
  const view=await preview(d,thread,'beta','接着做')
  assert.equal(view.version,2)
  assert.deepEqual(view.rounds,[{from:111,to:130}])
  assert.deepEqual(view.missing,[])
  assert.doesNotMatch(view.text,/永久采用青黑背景/)
  assert.ok(view.lookup.memory)
  assert.ok(d.store.thread(thread).memory.some(item=>item.text==='永久采用青黑背景'))
  assert.equal(view.summary.usage.calls,2)
  assert.equal(view.summary.usage.tokens,34)
  const sent=await d.send(thread,'接着做','beta')
  assert.equal(sent.state,'done',sent.error)
  assert.deepEqual(wire(d.calls.at(-1)).handoff,{type:'项目交接',text:view.text})
  assert.equal((await preview(d,thread,'alpha','问题 132')).mode,'renew')
  assert.equal((await stages(d,thread)).latest.version,2)
  const again=await summarize(d,thread,'beta')
  assert.equal(again.state,'done',again.error)
  assert.equal(again.from,111)
  assert.equal(again.usage.tokens,null)
  assert.equal((await stages(d,thread)).usage.unknownUsage,1)
})

test('未送达的 Grok 不改变映射；结果不明先核对并禁止自动重试，不能拿另一项目核对',async t=>{
  let behavior='unsent'
  const d=desk(t,({client})=>{
    if (client==='grok' && behavior==='unsent') throw Object.assign(new Error('官方客户端明确拒绝'),{notDispatched:true})
    if (client==='grok' && behavior==='unknown') throw new Error('断线')
    return '接续成功'
  })
  clients(d)
  const thread=d.project('gemini')
  await d.send(thread,'你好','gemini')
  const old=d.store.session(thread,'manager','gemini')
  const bad=await d.send(thread,'换客户端','grok')
  assert.equal(bad.notDispatched,true)
  assert.equal(bad.deliveryIssue,undefined)
  assert.deepEqual(d.store.session(thread,'manager','gemini'),old)
  await d.send(thread,'继续','gemini')
  assert.equal(d.calls.at(-1).id,old.id)
  assert.equal(wire(d.calls.at(-1)).handoff,undefined)
  behavior='unknown'
  const uncertain=await d.send(thread,'第二次切换','grok')
  const issue=uncertain.deliveryIssue
  assert.equal(issue.status,'unknown')
  await d.restart()
  clients(d)
  await assert.rejects(preview(d,thread,'grok','新请求'),/核对/)
  assert.throws(()=>d.command('send',{thread,client:'gemini',text:'第二次切换'}),/不明/)
  assert.equal(d.calls.length,4)
  const other=await d.send(undefined,'另一对话','gemini')
  const args={thread,batch:uncertain.id,hash:issue.hash,checked:true}
  assert.throws(()=>d.command('review-delivery',{...args,thread:other.thread}))
  assert.throws(()=>d.command('review-delivery',{...args,hash:'错'}))
  d.command('review-delivery',args)
  behavior='ok'
  const cleared=await preview(d,thread,'grok','新请求')
  assert.equal(cleared.mode,'renew')
  assert.doesNotMatch(cleared.text,/第二次切换/)
  assert.equal((await d.send(thread,'新请求','grok')).state,'done')
  assert.equal(d.calls.length,6)
})


test('阶段摘要在请求发出后重启，保留旧版和用量，必须核对中断记录才可以增量重做',async t=>{
  const hold=barrier()
  let attempts=0
  const d=desk(t,async c=>{
    if (c.step!=='stage-summary') return answer(c)
    if (++attempts===2) await hold.hold(c.signal)
    return '成功摘要 '+attempts
  })
  const thread=d.project()
  await rounds(d,thread,'alpha',1,10)
  const first=await summarize(d,thread,'alpha')
  assert.equal(first.state,'done')
  await rounds(d,thread,'alpha',11,18)
  const prior=await stages(d,thread)
  const args={thread,client:'alpha',digest:prior.plan.digest}
  const job=d.command('stage-summary',args).job
  await hold.reached
  assert.throws(()=>d.command('stage-summary',args),/整理/)
  assert.throws(()=>d.command('send',{thread,text:'期间发送',client:'alpha'}),/正在进行/)
  await d.restartFromSnapshot()
  const view=await stages(d,thread)
  assert.equal(view.jobs[0].id,job)
  assert.equal(view.jobs[0].state,'interrupted')
  assert.equal(view.usage.unknownUsage,1)
  assert.equal(view.latest.id,first.id)
  assert.equal(view.latest.text,'成功摘要 1')
  assert.equal(view.plan.from,prior.plan.from)
  assert.equal(view.plan.to,prior.plan.to)
  assert.equal(attempts,2)
  const detail=await handle(d.rt,{op:'summary-job',thread,job})
  assert.match(detail.steps[0].prompt,/成功摘要 1/)
  assert.equal(detail.steps[0].text,null)
  const next={...args,digest:view.plan.digest}
  assert.throws(()=>d.command('stage-summary',next),/先核对/)
  assert.throws(()=>d.command('stage-summary',{...next,checked:first.id}),/先核对/)
  assert.equal(attempts,2)
  const done=await summarize(d,thread,'alpha',{checked:job})
  assert.equal(done.state,'done',done.error)
  assert.equal(attempts,3)
  assert.equal((await stages(d,thread)).latest.version,2)
  assert.deepEqual(d.calls.filter(e=>e.step==='stage-summary').map(e=>e.client),['alpha','alpha','alpha'])
})

test('交接后的旧原文被替换，不得直接回查、整理或凭游标接回，必须重新核对实际内容',async t=>{
  const d=desk(t,c=>c.data.request==='查历史'?{action:'inspect',search:'替换内容'}:answer(c))
  const thread=d.project()
  const first=await d.send(thread,'问题 1')
  await d.send(thread,'问题 2','beta')
  d.store.exec('UPDATE original SET input=? WHERE id=?','替换内容',first.user)
  const read=await d.send(thread,'查历史','beta')
  assert.equal(read.state,'blocked')
  assert.match(read.error,/原文发生变化/)
  assert.doesNotMatch(d.calls.slice(1).map(c=>c.input).join(''),/替换内容/)
  await assert.rejects(stages(d,thread),/原文发生变化/)
  const view=await preview(d,thread,'alpha','问题 4')
  assert.equal(view.mode,'renew')
  assert.match(view.reason,/原文已变化/)
  assert.match(view.text,/替换内容/)
  assert.equal(view.summary.plan.parts,0)
})

test('原有版本内容被改动时必须重新交接，也不能将改动自动递交',async t=>{
  const d=desk(t,answer)
  const thread=d.project()
  d.command('memory-edit',{thread,version:0,action:'add',kind:'decision',topic:'主色',text:'深青色'})
  await d.send(thread,'问题 1')
  await d.send(thread,'问题 2','beta')
  assert.equal((await preview(d,thread,'alpha','问题 3')).mode,'return')
  const project=d.store.thread(thread)
  project.memory[0].text='银白色'
  d.store.saveThread(project)
  const next=await preview(d,thread,'alpha','问题 3')
  assert.equal(next.mode,'renew')
  assert.match(next.reason,/记忆版本或内容/)
  assert.doesNotMatch(next.text,/银白色|深青色/)
})

test('上一段手工背景已占满预算时仍能打开预览，不能静默裁剪，切换范围后只发送明确选中的内容',async t=>{
  const d=desk(t,answer)
  const thread=d.project()
  await rounds(d,thread,'alpha',1,4)
  const first=await preview(d,thread,'beta','问题 5')
  const full='仅本次'.repeat(12000)
  const request={thread,client:'beta',text:'问题 5',handoff:quote(first,full)}
  const done=await d.rt.wait(d.command('send',request).batch)
  assert.equal(done.state,'done',done.error)
  const back=await preview(d,thread,'alpha','问题 6')
  assert.equal(back.overBudget,true)
  assert.ok(back.text.includes(full))
  const next={thread,client:'alpha',text:'问题 6'}
  assert.throws(()=>d.command('send',{...next,handoff:quote(back)}),/材料过长/)
  const fresh=await preview(d,thread,'alpha','问题 6','none')
  assert.equal(fresh.text,'')
  const clean=await d.rt.wait(d.command('send',{...next,handoff:quote(fresh)}).batch)
  assert.equal(clean.state,'done',clean.error)
  assert.equal(wire(d.calls.at(-1)).handoff,undefined)
  const later=await preview(d,thread,'beta','问题 7')
  assert.doesNotMatch(later.text,/仅本次|问题 5/)
  assert.equal(later.excluded,5)
  assert.deepEqual(later.rounds,[{from:6,to:6}])
})

test('临时 Codex 同一进程只给新问题，重启保留两轮原文，确认后另起临时线程',async t=>{
  const opens=[]
  const d=desk(t,answer,{opened:entry=>opens.push(entry)})
  function ephemeral(){
    clients(d)
    const current=new Set()
    const open=d.rt.broker.open
    d.rt.broker.open=(...args)=>{
      const s=open(...args)
      s.temporary=true
      current.add(s.id)
      const close=s.close
      s.close=()=>{current.delete(s.id);close()}
      return s
    }
    d.store.subscriptions={generation:()=> 'mock-login',
      canContinue:(_,r)=>r.ephemeral && current.has(r.id)}
  }
  ephemeral()
  const thread=d.project('codex')
  await rounds(d,thread,'codex',1,2)
  const original=d.store.session(thread,'manager','codex')
  assert.equal(original.ephemeral,true)
  assert.equal(opens.length,1)
  assert.ok(d.calls.every(c=>!wire(c).handoff))
  const before=await preview(d,thread,'codex','问题 3')
  assert.equal(before.required,false)
  await d.restart()
  ephemeral()
  const next=await preview(d,thread,'codex','问题 3')
  assert.equal(next.mode,'renew')
  assert.match(next.reason,/临时线程已结束/)
  assert.deepEqual(next.rounds,[{from:1,to:2}])
  for(const word of ['问题 1','答复 1','问题 2','答复 2'])assert.ok(next.text.includes(word))
  assert.equal(opens.length,1)
  assert.equal(d.calls.length,2)
  await rounds(d,thread,'codex',3,3)
  assert.equal(opens.length,2)
  assert.equal(opens[1].previous,undefined)
  assert.notEqual(opens[1].id,original.id)
  assert.equal(wire(d.calls[2]).handoff.text,next.text)
  assert.equal(d.calls.length,3)
})
