import test from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {mkdirSync,writeFileSync,statSync} from 'node:fs'
import {join} from 'node:path'
import {desk} from './fixtures.js'
import {handle} from '../../src/desk/views.js'
import {inspect} from '../../src/desk/context.js'

const memory=(d,thread)=>handle(d.rt,{op:'memory',thread})
const update=(d,thread,params)=>d.command('memory-edit',{thread,version:d.store.thread(thread).memory.length,...params})
const project=(d,t)=>d.store.thread(t)
const sent=call=>JSON.parse(call.input.split('\n').at(-1))

test('管家增改撤销保留原文、范围和版本，不可用未授权的记忆覆盖手动条目，答复照常完成',async t=>{
  const d=desk(t,({step,data})=>{
    const item={kind:'fact',topic:'色彩',text:'深蓝'}
    return {answer:'答复'+data.request,memory:{
      新增:{...item,action:'add'},更正:{...item,action:'replace',text:'深绿',target:1},
      撤销:{action:'retire',kind:'fact',target:2},覆写:{...item,action:'replace',target:4}
    }[data.request]??{action:'unchanged'}}
  })
  const thread=d.project()
  const first=await d.send(thread,'新增')
  const second=await d.send(thread,'更正')
  assert.equal(second.state,'done',second.error)
  const retired=await d.send(thread,'撤销')
  assert.equal(retired.state,'done',retired.error)
  assert.equal(d.calls.length,3)
  const user={action:'add',kind:'decision',topic:'色彩',text:'保留黑色',key:randomUUID(),version:3}
  const req=update(d,thread,user)
  assert.deepEqual(update(d,thread,user),{...req,replay:true})
  assert.throws(()=>update(d,thread,{...user,key:randomUUID()}),/已更新/)
  const conflict=await d.send(thread,'覆写')
  assert.equal(conflict.state,'done')
  assert.equal(conflict.memory,'skipped')
  assert.ok(d.store.events(thread,0).some(e=>e.kind==='memory-skipped'&&e.batch===conflict.id))
  assert.equal(sent(d.calls.at(-1)).projectMemory,undefined)
  assert.doesNotMatch(d.calls.at(-1).input,/保留黑色/)
  const list=await memory(d,thread)
  assert.deepEqual(list.history.map(m=>[m.version,m.action,m.active]),[
    [1,'add',false],[2,'replace',false],[3,'retire',false],[4,'add',true]])
  assert.equal(list.history[0].cursor,first.answer)
  assert.equal(list.history[0].scope,thread)
  assert.equal(list.history[3].source,'user')
  await d.restart()
  assert.throws(()=>d.command('retry-memory',{thread,batch:conflict.id,answer:conflict.answer,version:4}))
  assert.deepEqual(d.calls.map(c=>c.step),['manager','manager','manager','manager'])
  assert.equal(d.store.entry(conflict.answer).meta.visible,true)
  const consent=d.rt.preview({thread,client:'beta',text:'回忆'})
  assert.doesNotMatch(consent.text,/保留黑色/)
  assert.equal(consent.lookup.memory,true)
  assert.doesNotMatch(consent.text,/深绿/)
  assert.match(consent.text,/答复覆写/)
  assert.equal(d.store.publication(conflict.id),undefined)
})

test('新增、更正和停用均不主动补充，只有主动回查才返回有效的项目记忆',async t=>{
  const d=desk(t,({data})=>data.request==='核对配色'?{action:'inspect',memory:'配色'}:'收到')
  const thread=d.project()
  update(d,thread,{action:'add',kind:'rule',topic:'配色',text:'深绿'})
  await d.send(thread,'问题一')
  await d.send(thread,'问题二')
  await d.send(thread,'核对配色')
  assert.deepEqual(sent(d.calls.at(-1)).memory.map(x=>x.text),['深绿'])
  update(d,thread,{action:'replace',target:1,kind:'rule',topic:'配色',text:'暗灰'})
  await d.send(thread,'问题三')
  await d.send(thread,'核对配色')
  assert.deepEqual(sent(d.calls.at(-1)).memory.map(x=>x.text),['暗灰'])
  update(d,thread,{action:'retire',target:2})
  await d.send(thread,'问题四')
  await d.send(thread,'核对配色')
  assert.deepEqual(sent(d.calls.at(-1)).memory,[])
  for (const call of d.calls.filter(c=>c.step==='manager')) {
    assert.equal(sent(call).projectMemory,undefined)
    assert.doesNotMatch(call.input,/深绿|暗灰|"revoked"/)
  }
  assert.deepEqual((await memory(d,thread)).history.map(e=>e.active),[false,false,false])
  const hand=d.rt.preview({thread,client:'beta',text:'下一轮'})
  assert.doesNotMatch(hand.text,/暗灰|深绿/)
  const standalone=await d.send(undefined,'独立会话')
  await assert.rejects(memory(d,standalone.thread),/独立/)
  assert.throws(()=>update(d,standalone.thread,{action:'add',kind:'rule',topic:'配色',text:'绿色'}),/空闲项目/)
})

for (const missing of [false,true]) test('T05 已核验，记忆'+(missing?'遗漏':'版本已变')+'不影响交付且拒绝二次发布',async t=>{
  const d=desk(t,({step,data})=>{
    if (step==='manager') return {action:'plan',tasks:[{id:'A',role:'作者',brief:'新建文件',kind:'write'}]}
    if (step==='write') return {summary:'准备完成',files:[{path:'demo.txt',text:'验证内容'}]}
    if (step==='review') return {summary:'通过',verdict:'pass'}
    const report={answer:'已完成交付',receipt:data.delivery.receipt}
    if (!missing) report.memory={action:'add',kind:'fact',topic:'文本文件',text:'已核验第一版',version:9}
    return report
  })
  const thread=d.project()
  const start=await d.send(thread,'创建文本')
  assert.equal(start.state,'approval',start.error)
  const args={thread,batch:start.id,revision:start.proposal.revision}
  d.command('approve',args)
  const pending=await d.rt.wait(start.id)
  assert.equal(pending.state,'done',pending.error)
  assert.equal(pending.memory,missing?'unchanged':'skipped')
  assert.ok(d.store.entry(pending.answer).meta.visible)
  const file=join(d.path,'demo.txt'), initial=statSync(file)
  assert.throws(()=>d.command('approve',args))
  assert.throws(()=>d.command('retry-memory',{...args,answer:pending.answer,version:0}))
  await d.restart()
  assert.throws(()=>d.command('finish',args))
  assert.equal(d.store.batch(start.id).state,'done')
  assert.equal(d.store.publication(start.id).state,'verified')
  assert.equal(statSync(file).ino,initial.ino)
  assert.equal(statSync(file).mtimeMs,initial.mtimeMs)
  assert.equal(d.store.events(thread,0).filter(e=>e.kind==='authorized').length,1)
  assert.equal((await memory(d,thread)).version,0)
  const preview=d.rt.preview({thread,client:'beta',text:'回顾'})
  assert.match(preview.text,/已完成交付/)
  assert.deepEqual(d.calls.map(c=>c.step),['manager','write','review','close'])
})

test('查找工程代码按字面量给出行号，管家按授权跨端回查历史回执，助手没有项目记忆和对话历史',async t=>{
  let id
  const d=desk(t,({step,data})=>{
    if (step==='manager' && data.request==='核对') return {action:'plan',tasks:[{id:'A',role:'核对',brief:'看看',kind:'read'}]}
    if (step==='read') return {summary:'第一版',details:'已核验的额外依据'}
    if (step==='close') return {answer:'检查完成',memory:''}
    if (step==='manager') return {action:'inspect',receipt:id,code:'button.test',path:'src'}
    return '查阅完成'
  })
  mkdirSync(join(d.path,'src'))
  writeFileSync(join(d.path,'src','example.js'),'// 标题\nbutton.test()\nbuttonxtest()\n')
  writeFileSync(join(d.path,'src','.hidden'),'button.test()\n')
  const thread=d.project()
  const first=await d.send(thread,'核对')
  id=first.tasks[0].call
  const next=await d.send(thread,'回顾依据')
  assert.equal(next.state,'done',next.error)
  const data=sent(d.calls.at(-1))
  assert.match(data.receipt.text,/已核验的额外依据/)
  assert.deepEqual(data.code.hits,[{path:'src/example.js',line:2,text:'button.test()'}])
  for (const request of [{memory:true},{search:'上次'},{record:first.user},{receipt:id}]) {
    assert.throws(()=>inspect(d.store,project(d,thread),first,first.tasks[0],null,request,'read'),/管家/)
  }
  const cross=await d.send(thread,'回顾依据','beta')
  assert.equal(cross.state,'done',cross.error)
  assert.equal(d.calls.at(-2).step,'manager')
  assert.doesNotMatch(d.calls.at(-2).input,/已核验的额外依据/)
  assert.equal(d.calls.at(-1).step,'inspect')
  assert.match(sent(d.calls.at(-1)).receipt.text,/已核验的额外依据/)
})


test('审查从根目录搜索新版本时同一子目录候选只读取一次，命中不重复',async()=>{
  const {codeSearch}=await import('../../src/desk/lookup.js')
  const reads=[]
  const ws={
    list:dir=>dir?[{name:'src/example.js'}]:[{name:'src',folder:true}],
    read:name=>{reads.push(name);return 'button.test()'}
  }
  const batch={sources:[],proposal:{files:[{name:'src/example.js',hash:'revision'},{name:'src/new.js',hash:'hash'}]}}
  const result=codeSearch(ws,batch,{kind:'review'},{code:'button.test'})
  assert.deepEqual(reads,['src/example.js','src/new.js'])
  assert.equal(result.hits.length,2)
  assert.equal(result.partial,false)
})
