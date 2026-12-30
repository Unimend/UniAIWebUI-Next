import test from 'node:test'
import assert from 'node:assert/strict'
import {desk} from './fixtures.js'
import {activeMemory,memoryHistory} from '../../src/desk/project-memory.js'

const agree='以后统一按这个方案做'
const green='以后统一使用深绿色'
const replacement='更正配色，以后统一使用蓝色'
const change=(quote,topic='配色')=>({action:'add',kind:'decision',topic,quote,text:quote})
const done=b=>assert.equal(b.state,'done',b.error)

test('自然讨论一次确认两个独立主题，随后一句更正和一句撤销由离线管家主动核对旧版本后同轮维护',async t=>{
  const d=desk(t),thread=d.project('local')
  done(await d.send(thread,green+'。以后所有页面都必须使用简体中文。','local'))
  const active=()=>activeMemory(d.store.thread(thread))
  assert.deepEqual(active().map(m=>[m.kind,m.topic]),[['decision','配色'],['rule','语言']])
  await d.restart()
  done(await d.send(thread,replacement+'。\n撤销语言规则。','local'))
  assert.equal(active().length,1)
  assert.equal(active()[0].target,1)
  assert.match(active()[0].text,/蓝色/)
  assert.deepEqual(memoryHistory(d.store.thread(thread)).map(m=>m.active),[false,false,true,false])
  assert.deepEqual(d.calls.map(c=>c.step),['manager','manager','inspect'])
  assert.equal(d.calls[1].data.facts,undefined)
  assert.deepEqual(d.calls[2].data.memory.map(m=>m.version).sort(),[1,2])
})

for (const statement of [
  '我反对以后统一使用深绿色。','我不确定以后统一使用深绿色。','请翻译下面的句子：\n'+green,
  '这是示例：\n'+green,'代码片段\n\x60\x60\x60txt\n'+green+'\n\x60\x60\x60','> '+green,
  '我不同意以下内容：\n'+green
]) test('未确认的原文不能升级为约定 · '+statement.split('\n')[0],async t=>{
  const d=desk(t)
  const thread=d.project('local')
  done(await d.send(thread,statement,'local'))
  assert.equal(activeMemory(d.store.thread(thread)).length,0)
  assert.equal(d.calls.length,1)
})

for (const [name,raw] of [
  ['单一完整方案','推荐方案：使用深绿色。\n正文保持黑色。'],
  ['含备选的讨论','推荐方案：使用深绿色。另一种是淡蓝色。'],
  ['多选','方案一：使用深绿色。\n方案二：保持原样。'],
  ['没有方案标题','使用深绿色。正文保持黑色。']
]) test('管家可按完整引用保存方案原文，内核只核对原始编号及内容 · '+name,async t=>{
  let record
  const d=desk(t,()=>record?{answer:'已整理',memory:{
    ...change(agree),text:raw.replace(/^推荐方案：/,'').replaceAll('\n',' '),basis:{record,quote:raw}
  }}:raw)
  const thread=d.project()
  record=(await d.send(thread,'请给出方案')).answer
  const b=await d.send(thread,agree)
  const facts=activeMemory(d.store.thread(thread))
  done(b)
  assert.equal(facts[0].basis,record)
  assert.equal(facts[0].cursor,b.user)
  assert.equal(d.store.entry(record).output,raw)
  assert.equal(d.calls.length,2)
})

test('同一句原话可支持两个主题，新增不隐式替换旧决定',async t=>{
  const d=desk(t,({data})=>({answer:'收到',memory:data.request===green?change(green):
    data.request===replacement?change(replacement,'新颜色'):{action:'batch',changes:[
      change(data.request,'字体'),change(data.request,'排版')
    ]}}))
  const thread=d.project()
  done(await d.send(thread,green))
  done(await d.send(thread,replacement))
  const last=await d.send(thread,'以后统一使用宋体')
  done(last)
  const active=activeMemory(d.store.thread(thread))
  assert.deepEqual(active.map(m=>m.topic),['配色','新颜色','字体','排版'])
  assert.ok(active.slice(2).every(m=>m.cursor===last.user))
})

test('继续编辑上次交付的网页属于工程修改，管家亲自修改也需程序检查和 T05，不能变成更正用户决定',async t=>{
  const d=desk(t)
  const thread=d.project('local')
  const send=text=>d.send(thread,text,'local')
  const submit=async text=>{
    const b=await send(text)
    assert.equal(b.state,'approval',b.error)
    if (text.startsWith('创建')) assert.equal(b.reviews.at(-1).verdict,'pass')
    else {
      assert.deepEqual(b.tasks,[])
      assert.equal(b.reviewer,null)
      assert.equal(b.proposal.files[0].actor,'manager')
      assert.ok(b.proposal.checks.every(c=>c.ok))
    }
    d.command('approve',{thread,batch:b.id,revision:b.proposal.revision})
    const result=await d.rt.wait(b.id)
    done(result)
    return result
  }
  const one=await submit('创建一个名为「晨光」的网页')
  await d.restart()
  const two=await submit('把上次网页的标题改为「晚风」')
  const three=await submit('把之前的页面标题改成「晚霞」')
  const versions=memoryHistory(d.store.thread(thread))
  assert.equal(versions.length,3)
  assert.deepEqual(versions.map(m=>m.active),[false,false,true])
  assert.deepEqual(versions.map(m=>m.revision),[one,two,three].map(b=>b.verified.revision))
  assert.ok(versions.every(m=>m.kind==='fact' && m.source==='manager'))
  assert.match(versions.at(-1).text,/晚霞/)
})

test('管家不能只改空白或全角标点，在另一个主题下重新激活用户停用的事实',async t=>{
  const d=desk(t,({data})=>({answer:'核对',memory:{action:'add',kind:'fact',
    topic:data.request==='初次'?'色调':'另一主题',text:data.request==='初次'?'默认蓝色。':' 默认蓝色 '}}))
  const thread=d.project()
  done(await d.send(thread,'初次'))
  d.command('memory-edit',{thread,version:1,target:1,action:'retire'})
  const next=await d.send(thread,'另一次')
  done(next)
  assert.equal(next.memory,'skipped')
  assert.equal(activeMemory(d.store.thread(thread)).length,0)
})
