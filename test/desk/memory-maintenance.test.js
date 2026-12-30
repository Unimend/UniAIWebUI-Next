import test from 'node:test'
import assert from 'node:assert/strict'
import {desk} from './fixtures.js'
import {memoryHistory,activeMemory,memoryVersion} from '../../src/desk/project-memory.js'

const fact=(topic,text,parts={})=>({kind:'fact',action:'add',topic,text,...parts})
const batch=(...changes)=>({action:'batch',changes})
const inspect=(d,id)=>d.store.thread(id)

test('同名条目可由管家分开记录，错误的版本不会写入半批或阻塞任务',async t=>{
  const first=fact('来源','核实于示例工程')
  const second=fact('来源','另一处来源')
  const d=desk(t,({data})=>({answer:'查过了。',memory:data.request==='首次'?
    batch(first,{...second,version:99}):batch(first,second)}))
  const thread=d.project()
  const bad=await d.send(thread,'首次')
  assert.equal(bad.state,'done',bad.error)
  assert.equal(bad.memory,'skipped')
  assert.equal(memoryVersion(inspect(d,thread)),0)
  await d.restart()
  const next=await d.send(thread,'另一次整理')
  assert.equal(next.state,'done',next.error)
  assert.deepEqual(activeMemory(inspect(d,thread)).map(m=>m.text),[first.text,second.text])
  assert.equal((await d.send(thread,'再核对一次')).memory,'unchanged')
  assert.equal(memoryVersion(inspect(d,thread)),2)
  assert.deepEqual(d.calls.map(c=>c.step),['manager','manager','manager'])
})

test('管家可以归并不同内容、撤回自己的版本，保留原始出处且不冒用手动条目',async t=>{
  const d=desk(t,({data,step})=>step==='manager'&&data.request==='合并'?{action:'inspect',memory:'主题'}:({answer:'整理',memory:{
    合并:{action:'merge',kind:'fact',target:1,into:2},
    不同:{action:'merge',kind:'fact',target:3,into:2},
    用户:{action:'merge',kind:'fact',target:4,into:2},
    撤回事实:{action:'retire',kind:'fact',target:2},
    旧版:fact('别的名字','已经核对')
  }[data.request??'合并']}))
  const id=d.project(), project=inspect(d,id)
  project.memory=['已经核对','已经核对','另一个内容','已经核对'].map((text,i)=>({
    version:i+1,topic:'主题'+i,action:'add',kind:'fact',text,source:i===3?'user':'manager',client:'alpha',scope:id}))
  d.store.saveThread(project)
  const merge=await d.send(id,'合并')
  assert.equal(merge.state,'done',merge.error)
  assert.equal(memoryHistory(inspect(d,id)).at(-1).mergedInto,2)
  assert.equal((await d.send(id,'不同')).memory,'updated')
  const manual=await d.send(id,'用户')
  assert.equal(manual.state,'done')
  assert.equal(manual.memory,'skipped')
  assert.equal(memoryVersion(inspect(d,id)),6)
  assert.equal((await d.send(id,'撤回事实')).memory,'updated')
  const past=await d.send(id,'旧版')
  assert.equal(past.state,'done')
  assert.deepEqual(activeMemory(inspect(d,id)).map(m=>m.version),[4,8])
  assert.equal(memoryHistory(inspect(d,id))[2].text,'另一个内容')
})

test('离线演练可由讨论确认方案、再更正和撤销，保留原文与指向来源的编号',async t=>{
  const d=desk(t)
  const thread=d.project('local')
  const send=text=>d.send(thread,text,'local')
  const plan=await send('给出一个配色方案')
  assert.equal(plan.state,'done',plan.error)
  assert.equal(memoryVersion(inspect(d,thread)),0)
  await d.restart()
  const agreed=await send('以后统一按这个方案做')
  assert.equal(agreed.state,'done',agreed.error)
  const first=activeMemory(inspect(d,thread))[0]
  assert.deepEqual([first.kind,first.text,first.basis,first.cursor],['decision','页面主色使用深绿色。',plan.answer,agreed.user])
  const corrected=await send('更正配色，以后统一使用蓝色')
  assert.equal(corrected.state,'done',corrected.error)
  assert.equal(activeMemory(inspect(d,thread))[0].target,1)
  assert.equal((await send('撤销配色决定')).memory,'updated')
  assert.deepEqual(activeMemory(inspect(d,thread)),[])
  assert.equal(memoryVersion(inspect(d,thread)),3)
  assert.deepEqual(d.calls.map(c=>c.step),['manager','manager','inspect','manager','inspect','manager','inspect'])
  assert.ok(d.calls.filter(c=>c.step==='manager').every(c=>!c.data.projectMemory&&!c.data.facts))
  const lookup=await send('查看第1轮')
  assert.equal(lookup.state,'done',lookup.error)
  assert.match(d.store.entry(lookup.answer).output,/页面主色使用深绿色/)
  assert.equal(memoryVersion(inspect(d,thread)),3)
})

test('收尾引文少半句不能冒用用户原话，实际结果告知同会话和已确认交接，不进入空白交接',async t=>{
  const original='项目长期决定是保留深海蓝，因为夜间工作不刺眼'
  const d=desk(t,({data})=>data.request==='继续'?{answer:'已核对'}:
    {answer:'已经记录',memory:{action:'add',kind:'decision',topic:'配色',text:original,quote:original}})
  const thread=d.project()
  const b=await d.send(thread,original+'，请在收尾时记住。')
  assert.equal(b.memory,'skipped')
  assert.equal(memoryVersion(inspect(d,thread)),0)
  const req={thread,client:'beta',text:'接手'}
  assert.match(d.rt.preview(req).text,/本轮长期记忆未写入/)
  assert.equal(d.rt.preview({...req,range:'none'}).text,'')
  assert.equal((await d.send(thread,'继续')).state,'done')
  assert.match(d.calls.at(-1).data.previousMemory,/未写入/)
  assert.equal(d.calls.length,2)
  assert.equal((await d.send(thread,'继续')).state,'done')
  assert.equal(d.calls.at(-1).data.previousMemory,undefined)
})
