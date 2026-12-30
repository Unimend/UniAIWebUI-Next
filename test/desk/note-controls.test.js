import test from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {desk,barrier} from './fixtures.js'
import {exchange} from '../../src/desk/transcript.js'
import {viewBatch} from '../../src/desk/views.js'

test('管家可选择排队、修改、撤回并保留顺序，交接和实际补话均排除旧稿',async t=>{
  const wait=barrier()
  const d=desk(t,async ({step,signal})=>{
    if(step==='manager'){await wait.hold(signal);return {action:'answer',answer:'旧答复'}}
    if(step==='supplement')return {action:'answer',answer:'已接收'}
  },{steer:async()=>{}})
  const thread=d.project()
  const send=d.command('send',{thread,client:'alpha',text:'请帮我做一个计划'})
  await wait.reached
  const who={...send,actor:'manager'}
  const a=d.command('note',{...who,text:'旧版',queued:true})
  assert.equal(a.status,'queued')
  const b=d.command('note',{...who,text:'删除我',queued:true})
  d.command('note',{...who,text:'第二条',queued:true})
  assert.throws(()=>d.command('edit-note',{...who,note:a.note,text:'  '}))
  assert.throws(()=>d.command('withdraw-note',{...who,note:a.note,actor:'other'}))
  const edit={op:'edit-note',key:randomUUID(),...who,note:a.note,text:'定稿'}
  const replacement=d.rt.command(edit)
  assert.equal(replacement.status,'queued')
  assert.equal(d.rt.command(edit).replay,true)
  assert.throws(()=>d.command('withdraw-note',{...who,note:a.note}))
  d.command('withdraw-note',{...who,note:b.note})
  wait.release()
  const done=await d.rt.wait(send.batch)
  assert.equal(done.state,'done',done.error)
  assert.deepEqual(d.calls[1].data.notes,['定稿','第二条'])
  assert.deepEqual(exchange(d.store,d.store.thread(thread),done,1).notes,['定稿','第二条'])
  assert.equal(d.steers.length,0)
  assert.deepEqual(viewBatch(d.rt,done).notes.map(n=>n.status),['withdrawn','delivered','withdrawn','delivered'])
  assert.throws(()=>d.command('edit-note',{...who,note:replacement.note,text:'太晚'}))
})
test('即时能力可用时把排队内容送到正确助手，重复点击不能重复发送，校验批次和尝试次数',async t=>{
  const wait=barrier()
  const d=desk(t,async ({step,signal})=>{
    if(step==='manager')return {action:'plan',tasks:[{id:'A',kind:'read',role:'查阅',brief:'阅读说明'}]}
    if(step==='read'){await wait.hold(signal);return {summary:'收到'}}
    if(step==='close')return {answer:'完成'}
  },{steer:async()=>{}})
  const thread=d.project()
  const send=d.command('send',{thread,client:'alpha',text:'请查阅'})
  await wait.reached
  const who={...send,actor:'A',attempt:1}
  const {note}=d.command('note',{...who,queued:true,text:'只查首页'})
  assert.throws(()=>d.command('steer-note',{...who,note,attempt:0}))
  assert.throws(()=>d.command('steer-note',{...who,note,actor:'manager'}))
  const command={...who,note,key:randomUUID(),op:'steer-note'}
  assert.equal(d.rt.command(command).status,'sending')
  assert.equal(d.rt.command(command).replay,true)
  assert.throws(()=>d.command('withdraw-note',{...who,note}))
  wait.release()
  const b=await d.rt.wait(send.batch)
  assert.equal(b.state,'done',b.error)
  assert.equal(d.steers.length,1)
  assert.equal(d.steers[0].id,d.calls[1].id)
  assert.equal(d.steers[0].text,'只查首页')
  assert.equal(b.notes[0].status,'delivered')
})
test('不支持即时补话时拒绝提早送出，撤回后不占用下一轮',async t=>{
  const wait=barrier()
  const d=desk(t,async ({signal})=>{await wait.hold(signal);return '完成'})
  const send=d.command('send',{client:'alpha',text:'看一下'})
  await wait.reached
  const {note}=d.command('note',{...send,text:'先放着'})
  assert.throws(()=>d.command('steer-note',{...send,note}),/即时补话/)
  assert.equal(d.command('withdraw-note',{...send,note}).status,'withdrawn')
  wait.release()
  const b=await d.rt.wait(send.batch)
  assert.equal(b.state,'done',b.error)
  assert.equal(d.calls.length,1)
  assert.equal(d.steers.length,0)
})
