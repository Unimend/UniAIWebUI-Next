import test from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {mkdirSync} from 'node:fs'
import {dirname,join} from 'node:path'
import {handle} from '../../src/desk/views.js'
import {barrier,desk} from './fixtures.js'

const green='配色就定用深绿色，以后统一使用深绿色'
const blue='更正配色，以后统一使用蓝色'
const undo='撤销配色决定'
const rule='以后所有页面都必须使用简体中文'
const plan='页面主色使用深绿色。'
const agree='以后统一按这个方案做'
const decision=(quote,fields={})=>({action:'add',kind:'decision',topic:'配色',text:quote,quote,...fields})
const replace=decision(blue,{action:'replace',target:1})
const retire=target=>({action:'retire',kind:'decision',target,quote:undo})
const follow=record=>decision(agree,{text:plan,basis:{record,quote:plan}})
const answer=(memory,text='已确认')=>({action:'answer',answer:text,memory})
const memory=(d,thread)=>handle(d.rt,{op:'memory',thread})
const unchanged={action:'unchanged'}

function origin(d,entry,batch,cursor=batch.user) {
  assert.equal(entry.scope,batch.thread)
  assert.equal(entry.source,'user')
  assert.equal(entry.curator,'manager')
  assert.equal(entry.cursor,cursor)
  const original=d.store.entry(cursor)
  assert.equal(original.batch,batch.id)
  assert.equal(original.actor,'manager')
  assert.equal(original.kind,cursor===batch.user?'user':'note')
}

// Unusable optional notes never hold a completed answer.
async function untouched(d,batch,before={version:0,history:[]}) {
  assert.equal(batch.state,'done',batch.error)
  assert.notEqual(batch.memory,'updated')
  assert.deepEqual(await memory(d,batch.thread),before)
}

for (const [text,kind,topic] of [[green,'decision','配色'],[rule,'rule','语言']]) {
  test('明确的 '+kind+' 与答复同轮落账一次，重启仍指向用户原句',async t=>{
    const d=desk(t,()=>answer(decision(text,{kind,topic})))
    const thread=d.project()
    const args={key:randomUUID(),thread,text,client:'alpha'}
    const sent=d.command('send',args)
    const b=await d.rt.wait(sent.batch)
    assert.equal(b.state,'done',b.error)
    assert.equal(b.memory,'updated')
    await d.restart()
    assert.deepEqual(d.command('send',args),{...sent,replay:true})
    const {version,history}=await memory(d,thread)
    assert.equal(version,1)
    assert.equal(history.length,1)
    const [row]=history
    assert.deepEqual([row.kind,row.topic,row.text,row.active],[kind,topic,text,true])
    origin(d,row,b)
    assert.equal(d.store.entry(row.cursor).input,text)
    assert.deepEqual(d.calls.map(c=>c.step),['manager'])
  })
}

test('管家提案本身不写入，重启后明确采纳时同时保留决定和方案两条原文编号',async t=>{
  let record
  const d=desk(t,()=>record?answer(follow(record)):answer(unchanged,plan))
  const thread=d.project()
  const suggested=await d.send(thread,'请给出一个配色方案')
  await untouched(d,suggested)
  record=suggested.answer
  await d.restart()
  const approved=await d.send(thread,agree)
  assert.equal(approved.state,'done',approved.error)
  assert.equal(approved.memory,'updated')
  const {version,history:[row]}=await memory(d,thread)
  assert.equal(version,1)
  origin(d,row,approved)
  assert.equal(row.basis,suggested.answer)
  assert.equal(JSON.parse(d.calls[1].input.split('\n').at(-1)).decisionBasis,undefined)
  assert.doesNotMatch(d.calls[1].input,/深绿色/)
  assert.equal(row.text,plan)
  assert.equal(JSON.parse(d.store.entry(row.basis).output).answer,plan)
  assert.equal(d.store.entry(row.cursor).input,agree)
  assert.deepEqual(d.calls.map(c=>c.step),['manager','manager'])
  assert.equal(d.calls[0].id,d.calls[1].id)
})

test('用户自然更正和撤销只追加版本，旧决定及其原文可以核对',async t=>{
  const proposals=new Map([[green,decision(green)],[blue,replace],[undo,retire(2)]])
  const d=desk(t,({data})=>answer(proposals.get(data.request)))
  const thread=d.project()
  const batches=[]
  for (const text of proposals.keys()) {
    const b=await d.send(thread,text)
    assert.equal(b.state,'done',b.error)
    assert.equal(b.memory,'updated')
    batches.push(b)
    await d.restart()
  }
  const {version,history}=await memory(d,thread)
  assert.equal(version,3)
  assert.deepEqual(history.map(m=>[m.version,m.action,m.target,m.active,m.supersededBy]),[
    [1,'add',undefined,false,2],[2,'replace',1,false,3],[3,'retire',2,false,undefined]
  ])
  assert.deepEqual(history.slice(0,2).map(m=>m.text),[green,blue])
  history.forEach((row,index)=>origin(d,row,batches[index]))
  assert.deepEqual(history.map(m=>d.store.entry(m.cursor).input),[green,blue,undo])
  assert.deepEqual(d.calls.map(c=>c.step),['manager','manager','manager'])
})

for (const [name,text,proposal] of [
  ['疑问句','以后统一使用深绿色可以吗？'],
  ['尚未确认的建议','我建议以后统一使用深绿色，还没决定。'],
  ['明确不留存','请不要记住，配色以后统一使用深绿色。'],
  ['截去否定前缀','我不同意“'+green+'”',decision(green)],
  ['伪造用户原话','你怎么看这个方案？',decision(green)],
  ['路径大小写不是逐字原文','固定放在 App/Assets 下',decision('固定放在 app/assets 下')],
  ['文件名空格是原文的一部分','保留 A B.txt',decision('保留 AB.txt')],
  ['引文和拟写入内容不符',green,decision(green,{text:blue})],
  ['模型自行指定来源编号',green,decision(green,{cursor:777777,source:'user'})],
  ['指代缺少前文依据',agree,decision(agree,{text:plan})],
  ['伪造不存在的原文编号',agree,follow(777777)]
]) {
  test(name+'不能写成用户决定',async t=>{
    const useLocal=!proposal && name!=='明确不留存'
    const d=useLocal?desk(t):desk(t,()=>answer(proposal??decision(text)))
    const client=useLocal?'local':'alpha'
    const b=await d.send(d.project(client),text,client)
    assert.equal(b.state,'done',b.error)
    await untouched(d,b)
    assert.equal(d.calls.length,1)
  })
}

test('未决定时的普通问答可直接结束，不要求为建议额外补记忆',async t=>{
  const d=desk(t,()=>'先保留为备选。')
  const b=await d.send(d.project(),'我建议以后统一使用深绿色，还没决定。')
  assert.equal(b.state,'done',b.error)
  await untouched(d,b)
  assert.equal(d.calls.length,1)
})

for (const [text,proposal] of [[blue,replace],[undo,retire(1)]]) {
  test('管家凭空给出 '+proposal.action+' 不能代替用户修改手动确认的决定',async t=>{
    const d=desk(t,()=>answer(proposal))
    const thread=d.project()
    d.command('memory-edit',{thread,version:0,action:'add',kind:'decision',topic:'配色',text:'主色使用黑色'})
    const before=await memory(d,thread)
    const b=await d.send(thread,'帮我回顾现有的配色决定')
    await untouched(d,b,before)
    assert.equal(d.calls.length,1)
  })
  test('用户亲自明确 '+proposal.action+' 时无需再到表单确认一次',async t=>{
    const d=desk(t,({step,data})=>{
      if (step==='manager') return {action:'inspect',memory:'配色'}
      assert.equal(data.memory[0].text,'主色使用黑色')
      return answer(proposal)
    })
    const thread=d.project()
    d.command('memory-edit',{thread,version:0,action:'add',kind:'decision',topic:'配色',text:'主色使用黑色'})
    const b=await d.send(thread,text)
    assert.equal(b.state,'done',b.error)
    const {history}=await memory(d,thread)
    assert.equal(history[0].active,false)
    assert.equal(history[1].action,proposal.action)
    assert.equal(history[1].target,1)
    origin(d,history[1],b)
    assert.deepEqual(d.calls.map(c=>c.step),['manager','inspect'])
    assert.doesNotMatch(d.calls[0].input,/主色使用黑色/)
  })
}

for (const [label,text,proposal] of [
  ['更正同时改名','主色就用海蓝吧',
    decision('主色就用海蓝吧',{topic:'界面主色',action:'replace',target:1})],
  ['自然表达暂停旧约定','之前那条配色就先算了吧',{...retire(1),quote:'之前那条配色就先算了吧'}],
  ['指定不存在的版本',undo,retire(777777)]
]) {
  test('有效版本由管家选择，内核保留原文和旧记录 · '+label,async t=>{
    const d=desk(t,({data})=>answer(data.request===green?decision(green):proposal))
    const thread=d.project()
    const original=await d.send(thread,green)
    assert.equal(original.state,'done',original.error)
    const before=await memory(d,thread)
    assert.equal(before.version,1)
    const next=await d.send(thread,text)
    assert.equal(next.state,'done',next.error)
    if (proposal.target===1) {
      const {history}=await memory(d,thread)
      assert.equal(history[0].text,green)
      assert.equal(history[0].active,false)
      assert.equal(history[1].target,1)
      assert.equal(history[1].action,proposal.action)
      origin(d,history[1],next)
    } else {
      await untouched(d,next,before)
      assert.equal(next.memory,'skipped')
    }
    assert.equal(d.calls.length,2)
  })
}

for (const kind of ['引文与原文不一致','提案来自另一个项目','只截取多个备选中的一项','新段排除了旧方案','中间已有另一方案']) {
  test('即使用户同意也须核对方案的出处 · '+kind,async t=>{
    let record
    const proposed=kind==='引文与原文不一致'?'页面主色使用淡蓝色。':
      kind==='只截取多个备选中的一项'?plan+'另一个选项是使用淡蓝色。':plan
    const d=desk(t,({data})=>record?answer(follow(record)):
      answer(unchanged,data.request==='换个方案'?'页面主色使用淡蓝色。':proposed))
    const thread=d.project()
    let source=thread
    if (kind==='提案来自另一个项目') {
      const path=join(dirname(d.path),'其他临时项目')
      mkdirSync(path)
      source=d.command('open',{path,client:'alpha'}).thread
    }
    const previous=await d.send(source,'请给出方案')
    assert.equal(previous.state,'done',previous.error)
    if (kind==='中间已有另一方案') assert.equal((await d.send(thread,'换个方案')).state,'done')
    record=previous.answer
    const request={thread,client:'alpha',text:agree}
    if (kind==='新段排除了旧方案') {
      const view=d.rt.preview({...request,range:'none'})
      assert.doesNotMatch(view.text,/深绿色/)
      request.handoff={range:view.range,digest:view.digest}
    }
    const b=await d.rt.wait(d.command('send',request).batch)
    assert.equal(b.state,'done',b.error)
    if (kind==='中间已有另一方案') {
      assert.equal((await memory(d,thread)).history[0].basis,record)
    } else await untouched(d,b)
    assert.equal(d.calls.length,kind==='中间已有另一方案'?3:2)
  })
}

const readPlan={action:'plan',tasks:[{id:'A',role:'核对',kind:'read',brief:'检查页面配色'}]}
for (const delegated of [false,true]) {
  test((delegated?'助手核对结束':'管家直接答复')+'后漏记仍完成，重启按原文回查，不重复原工作',async t=>{
    const d=desk(t,({step,data})=>{
      if (step==='manager' && data.request==='核对历史') return {action:'inspect',search:'深绿色',memory:'配色'}
      if (step==='inspect') return '已核实'
      if (step==='manager' && delegated) return readPlan
      if (step==='read') return {summary:'已完成检查'}
      return {action:'answer',answer:'已确认'}
    })
    const thread=d.project()
    const b=await d.send(thread,green)
    assert.equal(b.state,'done',b.error)
    assert.equal(b.memory,'unchanged')
    await untouched(d,b)
    await d.restart()
    assert.throws(()=>d.command('retry-memory',{thread,batch:b.id,answer:b.answer,version:0}))
    const next=await d.send(thread,'核对历史')
    assert.equal(next.state,'done',next.error)
    assert.deepEqual(d.calls.map(c=>c.step),[...(delegated?['manager','read','close']:['manager']),'manager','inspect'])
    const last=d.calls.at(-1)
    assert.equal(last.id,d.calls[0].id)
    assert.deepEqual(last.data.memory,[])
    assert.equal(last.data.history[0].id,b.user)
    assert.equal(last.data.history[0].snippet,green)
    assert.equal(d.store.entry(b.answer).meta.visible,true)
    assert.equal(d.store.publication(b.id),undefined)
    assert.equal((await memory(d,thread)).version,0)
  })
}

for (const actor of ['manager','A']) for (const immediate of [true,false]) {
  const direct=actor==='manager'
  const label=direct?'送达管家的补话能成为决定，引用补话原文编号':'只送给助手的同一句补话不能成为管家确认的项目决定'
  test((immediate?'即时':'排队')+label,async t=>{
    const gate=barrier()
    const d=desk(t,async ({step,signal})=>{
      if (!direct && step==='manager') return readPlan
      if (step===(direct?'manager':'read')) await gate.hold(signal)
      if (step==='read' || !direct && step==='supplement') return {summary:'助手收到的要求是'+green}
      return answer(decision(green))
    },{steer:immediate?async ()=>{}:undefined})
    const thread=d.project()
    const cmd=d.command('send',{thread,client:'alpha',text:'先检查页面配色'})
    await gate.reached
    let note
    try { note=d.command('note',{...cmd,actor,attempt:1,text:green}).note }
    finally { gate.release() }
    const b=await d.rt.wait(cmd.batch)
    assert.equal(b.notes[0].id,note)
    assert.equal(b.notes[0].status,'delivered')
    assert.equal(d.store.entry(note).actor,actor)
    assert.equal(d.steers.length,immediate?1:0)
    const target=direct?b.session:b.tasks[0].session
    if (immediate) assert.equal(d.steers[0].id,target)
    else {
      const extra=d.calls.find(c=>c.step==='supplement')
      assert.equal(extra.id,target)
      assert.deepEqual(extra.data.notes,[green])
    }
    if (!direct) {
      await untouched(d,b)
      assert.deepEqual(d.calls.map(c=>c.step),immediate?['manager','read','close']:['manager','read','supplement','close'])
      return
    }
    assert.equal(b.state,'done',b.error)
    const {version,history:[row]}=await memory(d,thread)
    assert.equal(version,1)
    origin(d,row,b,note)
    assert.equal(row.text,green)
    assert.equal(d.calls.length,immediate?1:2)
  })
}
