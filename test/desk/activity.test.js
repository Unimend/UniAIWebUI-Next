import test from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {desk,barrier} from './fixtures.js'
import {handle,viewBatch} from '../../src/desk/views.js'
import {groupProgress,taskLabel,tokenLabel} from '../../web/desk/ui.js'
import {inspect} from '../../src/desk/context.js'

function nativeFixture(t,ask) {
  const d=desk(t)
  d.rt.catalog=()=>['codex','beta'].map(id=>({id,available:true}))
  d.rt.broker.open=(client,root,previous)=>({
    id:previous?.id??randomUUID(),model:client+'-stub',canSteer:()=>true,
    steer:async()=>{throw new Error('模拟补话失败')},close(){},
    ask:(text,options)=>ask({client,text,...options})
  })
  return d
}
const note=(id,text='准备材料')=>({kind:'progress',id,phase:'commentary',text})
const response=text=>({text,tokens:31,contextWindow:123456})

test('已完成进度独立归档，搜索、压缩、原文排序、重启与跨客户端交接不重复计算',async t=>{
  let extra
  const waiting=barrier()
  const d=nativeFixture(t,async({onText,onActivity,signal,client,data})=>{
    if(client==='beta') {
      assert.deepEqual(data.handoff.history.map(r=>r.text),['只问一次','完成答复'])
      return {text:'收到'}
    }
    extra=onActivity
    onText('准备材料')
    onActivity(note('one'))
    onActivity(note('one','重复事件'))
    onActivity({kind:'progress',id:'unknown',phase:'unknown',text:'未知内容'})
    onActivity({kind:'compacted',id:'two'})
    onActivity({kind:'compacted',id:'two'})
    await waiting.hold(signal)
    onActivity({...note('three','已核对材料'),phase:'partial_answer'})
    onText('完成答复')
    return response('完成答复')
  })
  const {thread,batch}=d.command('send',{text:'只问一次',client:'codex'})
  await waiting.reached
  const live=viewBatch(d.rt,d.store.batch(batch))
  assert.equal(live.stream,'准备材料')
  assert.equal(live.roles[0].compactions,1)
  assert.equal(live.roles[0].progress,1)
  assert.equal(live.answer,'')
  waiting.release()
  const b=await d.rt.wait(batch)
  assert.equal(b.state,'done',b.error)
  extra(note('late','不再接受进度'))
  const view=viewBatch(d.rt,b)
  assert.equal(view.answer,'完成答复')
  assert.equal(view.roles[0].contextWindow,123456)
  assert.equal(view.roles[0].progress,2)
  assert.equal(view.metrics.tokens,31)
  assert.equal(view.metrics.calls,1)
  const records=await handle(d.rt,{op:'entries',thread,batch,actor:'manager'})
  assert.deepEqual(records.map(r=>r.kind),['user','turn','progress','progress'])
  assert.deepEqual(groupProgress(records)[1].progress.map(r=>r.output),['准备材料','已核对材料'])
  assert.equal(d.store.session(thread,'manager','codex').cursor,b.answer)
  assert.equal(d.store.search(thread,'准备材料').length,1)
  const events=d.store.events(thread,0)
  assert.equal(events.filter(e=>e.kind==='context-compacted').length,1)
  assert.ok(!JSON.stringify(events).includes('准备材料'))
  const registered=d.rt.broker.open,clients=d.rt.catalog
  await d.restart()
  d.rt.catalog=clients
  d.rt.broker.open=registered
  assert.equal(viewBatch(d.rt,d.store.batch(batch)).roles[0].progress,2)
  assert.equal((await d.send(thread,'切换','beta')).state,'done')
})

test('附加说明未确认时答复和客户端报告用量保留为未验收原文，不当成正式回执',async t=>{
  const waiting=barrier()
  const d=nativeFixture(t,async({onActivity,onText,signal})=>{
    await waiting.hold(signal)
    onText('待核实的最终文本')
    onText('最后一条进度')
    onActivity(note('final-note','最后一条进度'))
    return response('待核实的最终文本')
  })
  const {thread,batch}=d.command('send',{text:'试验',client:'codex'})
  await waiting.reached
  d.command('note',{thread,batch,text:'请确认'})
  waiting.release()
  const b=await d.rt.wait(batch)
  assert.equal(b.state,'blocked')
  const view=viewBatch(d.rt,b)
  assert.equal(view.answer,'')
  assert.equal(view.metrics.tokens,31)
  assert.equal(d.store.entry(b.managerCall).output,'待核实的最终文本')
  assert.equal(d.store.entry(b.managerCall).meta.visible,false)
  assert.ok(!d.store.events(thread,0).some(e=>e.kind==='receipt'))
  assert.equal(d.store.search(thread,'最后一条进度').length,1)
})

test('停止后忽略进度，不将未完成的进度计为答复或重复保存',async t=>{
  const wait=barrier()
  let activity,refresh
  const d=nativeFixture(t,async({onActivity,onText,signal})=>{
    activity=onActivity
    refresh=onText
    onText('检查中')
    onActivity(note('p','检查中'))
    await wait.hold(signal)
  })
  const {thread,batch}=d.command('send',{text:'中断测试',client:'codex'})
  await wait.reached
  d.command('stop',{thread,batch})
  const b=await d.rt.wait(batch)
  activity(note('late','迟到进度'))
  refresh('迟到内容')
  assert.equal(b.state,'stopped')
  assert.equal(d.store.search(thread,'迟到').length,0)
  assert.equal(d.store.search(thread,'检查中').length,1)
  assert.equal(d.store.entry(b.managerCall).output,'')
  assert.equal(viewBatch(d.rt,b).metrics.tokens,null)
})

test('进度不会挤掉可交接的历史，但可以按明确编号查询，并标明过程记录',async t=>{
  const d=nativeFixture(t,async({data,onActivity})=>{
    if(data.request==='旧约定') return response('代号为雪原')
    for(let n=0;n<15;n++) onActivity(note('p'+n,'正在查询代号'))
    return response('已记录')
  })
  const thread=d.project('codex')
  await d.send(thread,'旧约定','codex')
  await d.send(thread,'更多进度','codex')
  const b=await d.send(thread,'本轮代号','codex')
  const shared=inspect(d.store,d.store.thread(thread),b,null,null,{search:'代号'})
  assert.deepEqual(shared.history.map(r=>r.snippet),['代号为雪原'])
  const id=d.store.search(thread,'正在查询代号',40).find(r=>r.batch!==b.id).id
  const item=inspect(d.store,d.store.thread(thread),b,null,null,{record:id})
  assert.equal(item.record.kind,'progress')
})

test('助手交卷后分清管家、工程检查、审批，部分用量单列且不替代总量',()=>{
  const turns=[{id:4,actor:'manager',kind:'turn',meta:JSON.stringify({state:'streaming',tokens:null})},
    {id:3,actor:'A',kind:'turn',meta:JSON.stringify({tokens:9750})},
    {id:2,actor:'B',kind:'turn',meta:JSON.stringify({tokens:15000})},
    {id:1,actor:'manager',kind:'turn',meta:JSON.stringify({tokens:1000})}]
  const rt={store:{rows:()=>turns},broker:{isImmediate:()=>false}}
  const b={id:'b',state:'working',tasks:[{id:'A',status:'done'},{id:'B',status:'done'}],notes:[]}
  const view=viewBatch(rt,b)
  assert.equal(view.metrics.tokens,null)
  assert.equal(view.metrics.reportedCalls,3)
  assert.equal(tokenLabel(view.metrics,true),'已回报 25,750 Token')
  assert.equal(tokenLabel(view.roles[0]),'已回报 1,000 Token')
  assert.equal(taskLabel(view),'管家处理中')
  assert.equal(taskLabel({...view,activeTool:{tool:'browser'}}),'工程验收中')
  assert.equal(taskLabel({...view,state:'assessing'}),'AI 审批中')
  b.tasks[0].status='running'
  assert.equal(taskLabel(viewBatch(rt,b)),'管家与 1 位助手工作中')
  turns[0].meta=JSON.stringify({state:'done',tokens:250})
  const final=viewBatch(rt,b)
  assert.equal(taskLabel(final),'1 位助手工作中')
  assert.equal(tokenLabel(final.metrics),'26,000 Token')
  assert.equal(final.metrics.reportedCalls,undefined)
  assert.equal(tokenLabel({tokens:null},true),'等待用量')
  assert.equal(tokenLabel({tokens:null}),'用量未知')
})
