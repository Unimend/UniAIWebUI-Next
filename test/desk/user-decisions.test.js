import test from 'node:test'
import assert from 'node:assert/strict'
import {desk} from './fixtures.js'
import {activeMemory,memoryHistory} from '../../src/desk/project-memory.js'
import {handle} from '../../src/desk/views.js'

const accepted='以后统一使用深绿色。'
const revoked='之前的配色约定先取消吧。'
const annotated=kind=>({action:'add',topic:'配色',text:accepted,quote:accepted,kind})
const fact={action:'add',kind:'fact',topic:'交付页面',text:'页面已通过检查。'}
function setup(t,kind,proposal) {
  const d=desk(t,({step,data})=>{
    if (data.request===accepted) return {answer:'已了解',memory:{action:'batch',changes:[annotated(kind),fact]}}
    if (data.request===revoked) return {answer:'好的',memory:{action:'retire',kind,quote:revoked,target:1}}
    if (step==='manager') return {action:'inspect',memory:'配色'}
    assert.equal(step,'inspect')
    return {answer:'已回顾',memory:proposal}
  })
  return {d,thread:d.project()}
}
for (const kind of ['decision','rule']) for (const action of ['retire','replace','merge'])
test('查到用户原话不代表可以自行更改 · '+kind+' · '+action,async t=>{
  const cmd=action==='merge'?{action,kind:'fact',target:1,into:2}:action==='replace'?
    {action,kind,target:1,topic:'配色',text:'管家更喜欢橙色。'}:{action,kind,target:1}
  const {d,thread}=setup(t,kind,cmd)
  const a=await d.send(thread,accepted)
  assert.equal(a.memory,'updated')
  await d.restart()
  const b=await d.send(thread,'只回顾之前谈过的要求')
  assert.equal(b.state,'done',b.error)
  assert.equal(b.memory,'skipped')
  assert.ok(d.calls.at(-1).data.memory.some(m=>m.version===1))
  const reason=(await handle(d.rt,{op:'evidence',thread,batch:b.id})).find(e=>e.kind==='memory-skipped')
  assert.match(reason.data.reason,/用户原文/)
  assert.deepEqual(activeMemory(d.store.thread(thread)).map(m=>m.version),[1,2])
  assert.equal(d.store.entry(a.user).input,accepted)
})
for (const action of ['add','replace']) test('通过日常对话撤销的原话不能作为无引文事实再次生效 · '+action,async t=>{
  const {d,thread}=setup(t,'decision',{action,kind:'fact',topic:'备忘',text:'以后统一使用深绿色',
    ...(action==='replace'?{target:2}:{})})
  await d.send(thread,accepted)
  const undo=await d.send(thread,revoked)
  assert.equal(undo.memory,'updated',undo.error)
  await d.restart()
  const b=await d.send(thread,'回顾一下配色')
  assert.equal(b.memory,'skipped')
  assert.equal(b.state,'done')
  const history=memoryHistory(d.store.thread(thread))
  assert.deepEqual(history.filter(r=>r.active).map(r=>r.version),[2])
  assert.equal(history[0].supersededBy,3)
  assert.equal(history[2].cursor,undo.user)
})

