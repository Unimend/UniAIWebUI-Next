import test from 'node:test'
import assert from 'node:assert/strict'
import {desk,barrier} from './fixtures.js'
import {handle} from '../../src/desk/views.js'
import {activeMemory,memoryHistory} from '../../src/desk/project-memory.js'
import {transcript} from '../../src/desk/transcript.js'
import {coverage} from '../../web/desk/handoff-ui.js'
import {recall} from '../../src/desk/lookup.js'

const wire=call=>JSON.parse(call.input.split('\n').at(-1))
const done=b=>{assert.equal(b.state,'done',b.error);return b}
const project=(d,id)=>d.store.thread(id)
async function summarize(d,thread) {
  const {plan}=await handle(d.rt,{op:'summary-state',thread})
  const {job}=d.command('stage-summary',{thread,client:'alpha',digest:plan.digest})
  const result=await d.rt.waitSummary(thread,job)
  done(result)
  return result
}

for (const length of [1212,2412,35000,40012]) test('交接保留最近的问答和补话 · '+length+' 字符',async t=>{
  const gate=barrier()
  const reply='起点'+'画'.repeat(length-4)+'终点'
  const stage=length===35000?'长'.repeat(1780):'过往内容摘要'
  const d=desk(t,async c=>{
    if (c.step==='stage-summary') return stage
    if (c.data.request==='上一轮的问题') {await gate.hold(c.signal); return reply}
    return '已答复'
  },{steer:async()=>{}})
  const thread=d.project()
  for (let i=1;i<=4;i++) done(await d.send(thread,'较早的问题 #'+i))
  const cmd=d.command('send',{thread,client:'alpha',text:'上一轮的问题'})
  await gate.reached
  const extra=d.command('note',{...cmd,actor:'manager',text:'已送达的补话'})
  gate.release()
  const previous=done(await d.rt.wait(cmd.batch))
  const request={thread,client:'beta',text:'新的问题只出现一次'}
  const before=d.rt.preview(request)
  assert.equal(before.text.includes(reply),length<=35000)
  const job=await summarize(d,thread)
  assert.equal(job.to,4)
  assert.equal(job.recent,1)
  assert.ok(!job.steps.some(s=>s.prompt.includes('上一轮的问题')))
  await d.restart()
  const view=d.rt.preview(request)
  assert.ok(view.text.length<=view.limit)
  assert.equal(view.text.includes(stage),length!==35000)
  assert.equal(view.omittedSummary,length===35000)
  assert.match(view.text,/上一轮的问题.*已送达的补话.*起点.*终点/s)
  assert.equal(view.text.split('起点').length,2)
  if (length<=35000) {
    assert.ok(view.text.includes(reply))
    assert.deepEqual(view.rounds,[{from:5,to:5}])
    assert.deepEqual(view.refs,[{number:5,ids:[previous.user,extra.note,previous.answer]}])
  } else {
    assert.equal(view.excerpt,5)
    assert.equal(coverage({excerpt:5,rounds:[]}), '第 5 轮首尾摘录')
    assert.match(coverage(view),/第 5 轮首尾摘录/)
    assert.deepEqual(view.rounds,[])
    assert.match(view.text,/中段原文已省略/)
    assert.deepEqual(view.missing,[{from:5,to:5}])
  }
  done(await d.send(thread,request.text,request.client))
  const sent=d.calls.at(-1)
  assert.equal(wire(sent).handoff.text,view.text)
  assert.equal(sent.input.split(request.text).length,2)
  assert.equal(wire(sent).request,request.text)
  assert.deepEqual(wire(sent).projectMemory,undefined)
})

test('已有摘要覆盖最后一轮时仍补回原文，明确选择仅本次时不补',async t=>{
  const original='只有一轮的完整答复'
  const d=desk(t,c=>c.step==='stage-summary'?'摘要未写细节':original)
  const thread=d.project()
  done(await d.send(thread,'我的原话'))
  const job=await summarize(d,thread)
  assert.equal(job.to,1)
  const args={thread,client:'beta',text:'现在问'}
  await d.restart()
  const full=d.rt.preview(args)
  assert.match(full.text,/摘要未写细节.*我的原话.*只有一轮的完整答复/s)
  assert.deepEqual(full.rounds,[{from:1,to:1}])
  const none=d.rt.preview({...args,range:'none'})
  assert.equal(none.text,'')
  assert.equal(none.lookup.memory,false)
})

test('此前漏记、后来更正、重启、接回原会话，管家按需回查两份依据',async t=>{
  const original='项目配色固定为青色。'
  const fact='后台按钮采用青色，未修改用户页面'
  const replacement='新约定，后台按钮使用紫色'
  const d=desk(t,c=>{
    if (c.step==='inspect') {
      assert.equal(c.data.record.text,original)
      assert.equal(c.data.memory[0].text,fact)
      return {answer:'已核对，采用紫色',memory:{action:'replace',target:1,kind:'decision',
        topic:'后台按钮',text:replacement}}
    }
    if (c.data.request===original) return '明白。'
    if (c.data.request==='整理决定') return {answer:'已整理。',memory:{action:'add',kind:'decision',topic:'配色',text:fact}}
    if (c.client==='beta') return {action:'inspect',record:1,memory:'配色'}
    return '收到。'
  })
  const thread=d.project()
  const first=done(await d.send(thread,original))
  assert.equal(first.memory,'unchanged')
  const manager=project(d,thread).manager
  done(await d.send(thread,'整理决定'))
  const old=d.calls[0].id
  const changed=done(await d.send(thread,'改用紫色','beta'))
  assert.equal(changed.memory,'updated')
  assert.doesNotMatch(d.calls[2].input,/后台按钮采用青色/)
  assert.match(d.calls[2].input,/项目配色固定为青色/)
  assert.equal(d.calls[3].step,'inspect')
  await d.restart()
  const back=done(await d.send(thread,'继续','alpha'))
  assert.equal(back.route.mode,'return')
  assert.equal(d.calls.at(-1).id,old)
  assert.doesNotMatch(d.calls.at(-1).input,/已失效的记忆|新约定，后台按钮使用紫色|"projectMemory"/)
  assert.equal(project(d,thread).manager,manager)
  assert.deepEqual(activeMemory(project(d,thread)).map(m=>m.text),[replacement])
  assert.deepEqual(memoryHistory(project(d,thread)).map(m=>m.active),[false,true])
  assert.equal(transcript(d.store,project(d,thread)).rows.length,4)
})

for (const range of ['auto','recent','none','edited']) test('旧版待收尾原话独立查询与交接范围 · '+range,async t=>{
  const text='旧版漏记的墨竹图案'
  const d=desk(t,c=>c.step==='inspect'?'已核实':c.data.request==='搜索旧原文'?
    {action:'inspect',search:'墨竹图案'}:'未核对的内部答复')
  const thread=d.project()
  const previous=done(await d.send(thread,text))
  // Recreate a legacy pending record in the isolated ledger only.
  previous.state='memory-pending'
  previous.pendingMemory=true
  d.store.save(previous,'fixture')
  const same=done(await d.send(thread,'搜索旧原文'))
  assert.equal(d.calls.at(-1).data.history[0].id,previous.user)
  assert.equal(d.calls.at(-1).data.history[0].status,'memory-pending')
  assert.equal(recall(d.store,project(d,thread),same,null,{record:previous.user},same.session).record.text,text)
  assert.throws(()=>recall(d.store,project(d,thread),same,null,{record:previous.answer},same.session))
  assert.throws(()=>recall(d.store,project(d,thread),same,{id:'worker'},{record:previous.user},same.session))
  await d.restart()
  const req={thread,client:'beta',text:'搜索旧原文',range:range==='edited'?'renew':range}
  const view=d.rt.preview(req)
  assert.doesNotMatch(view.text,/墨竹图案|未核对的内部答复/)
  const handoff={digest:view.digest,range:view.range,...(range==='edited'?{edited:'仅含新材料'}:{})}
  const b=done(await d.rt.wait(d.command('send',{thread,client:req.client,text:req.text,handoff}).batch))
  const hits=d.calls.at(-1).data.history
  assert.equal(hits.length,range==='auto'?1:0)
  if (range==='auto') {
    assert.equal(hits[0].snippet,text)
    assert.equal(hits[0].round,undefined)
    assert.equal(recall(d.store,project(d,thread),b,null,{source:previous.id},b.session).source.ids.length,1)
  } else assert.throws(()=>recall(d.store,project(d,thread),b,null,{record:previous.user},b.session))
  await d.restart()
  done(await d.send(thread,'搜索旧原文','alpha'))
  assert.equal(d.calls.at(-1).data.history.length,range==='auto'?1:0)
})

test('旧版交付需重新收尾，内核不替管家停用同批的长期记忆',async t=>{
  let closes=0
  const d=desk(t,({step,data})=>{
    if (step==='manager') return {action:'plan',tasks:[{id:'doc',role:'编辑',kind:'write',brief:'创建说明'}]}
    if (step==='write') return {summary:'候选',files:[{path:'about.txt',text:'简介'}]}
    if (step==='review') return {summary:'核对通过',verdict:'pass'}
    if (step==='close') return {receipt:data.delivery.receipt,answer:'核验通过',
      ...(closes++===0?{memory:{action:'add',kind:'fact',topic:'说明',text:'说明位于 about.txt'}}:{})}
    throw Error(step)
  })
  const thread=d.project()
  const task=await d.send(thread,'创建项目说明')
  assert.equal(task.state,'approval',task.error)
  const args={thread,batch:task.id,revision:task.proposal.revision}
  d.command('approve',args)
  const first=done(await d.rt.wait(task.id))
  const original=memoryHistory(project(d,thread))
  assert.equal(original.length,1)
  first.state='memory-pending'
  d.store.save(first,'fixture')
  await d.restart()
  d.command('finish',args)
  const next=done(await d.rt.wait(task.id))
  assert.notEqual(first.answer,next.answer)
  assert.equal(next.memory,'unchanged')
  assert.deepEqual(memoryHistory(project(d,thread)),original)
  assert.deepEqual(d.calls.map(c=>c.step),['manager','write','review','close','close'])
  assert.equal(d.store.events(thread,0).filter(event=>event.kind==='verified').length,1)
})

test('长回答和二十多条补话仍同时保留，超出预算的部分显式标注',async t=>{
  const gate=barrier()
  const d=desk(t,async c=>{await gate.hold(c.signal);return '开篇'+'余'.repeat(42000)+'结尾'}, {steer:async()=>{}})
  const thread=d.project()
  const cmd=d.command('send',{thread,client:'alpha',text:'请整理说明'})
  await gate.reached
  const notes=Array.from({length:22},(_,i)=>'确认补充第'+i+'项')
  try {
    for (const text of notes) d.command('note',{...cmd,actor:'manager',text})
    await new Promise(resolve=>setImmediate(resolve))
  } finally { gate.release() }
  const b=done(await d.rt.wait(cmd.batch))
  assert.ok(b.notes.every(n=>n.status==='delivered'))
  const view=d.rt.preview({thread,client:'beta',text:'继续'})
  assert.equal(view.overBudget,false)
  assert.equal(view.excerpt,1)
  for (const text of notes) assert.ok(view.text.includes(text))
  assert.ok(view.text.length<=view.limit && view.text.length>35000)
  assert.match(view.text,/请整理说明.*开篇.*中段原文已省略.*结尾/s)
})
