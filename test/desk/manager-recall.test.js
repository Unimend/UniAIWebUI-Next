import test from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {barrier,desk} from './fixtures.js'
import {handle} from '../../src/desk/views.js'

// Real Runtime, handoff approval, journal, native session bindings and summary
// jobs. Only the fixture's model sessions and command executor are synthetic.
function project(t,reply,options) {
  const d=desk(t,call=>d.reply(call),options)
  d.reply=reply
  d.thread=d.project()
  return d
}
function done(batch) { assert.equal(batch.state,'done',batch.error) }
const wire=call=>JSON.parse(call.input.split('\n').at(-1))

// Drive a single confirmed switch from an ordinary question. The simulated
// manager receives only the actual wire data, not extra fixture properties.
async function transfer(d,client,text,steps,{range='auto',edited,absent}={}) {
  const {thread}=d
  const count=d.calls.length
  const view=d.rt.preview({thread,client,text,range})
  assert.equal(view.required,true)
  assert.equal(d.calls.length,count)
  const handoff={range,digest:view.digest,...(edited===undefined?{}:{edited})}
  let index=0,failure
  d.reply=call=>{
    try {
      const data=wire(call)
      assert.equal(call.client,client)
      assert.equal(call.step,index?'inspect':'manager')
      if (!index) {
        assert.equal(data.request,text)
        assert.equal(data.handoff?.text??'',edited??view.text)
        if (absent) assert.doesNotMatch(call.input,absent)
      }
      const request=steps[index++](data)
      if (index===steps.length) {
        assert.equal(request,undefined)
        return '已核对依据。'
      }
      assert.ok(request)
      return {action:'inspect',...request}
    } catch (e) { failure=e; throw e }
  }
  const args={thread,text,client,handoff,key:randomUUID()}
  const accepted=d.command('send',args)
  const result=await d.rt.wait(accepted.batch)
  if (failure) throw failure
  done(result)
  assert.deepEqual(d.command('send',args),{...accepted,replay:true})
  assert.equal(d.calls.length-count,steps.length)
  assert.equal(new Set(d.calls.slice(count).map(c=>c.id)).size,1)
  return view
}

function hit(history,batch,id,round,actor,keyword) {
  const row=history.find(item=>item.id===id)
  assert.ok(row,'检索结果缺少第 '+round+' 轮的原文 #'+id)
  assert.equal(row.batch,batch)
  assert.equal(row.round,round)
  assert.equal(row.actor,actor)
  assert.ok(typeof row.kind==='string' && row.kind)
  assert.ok(row.snippet.includes(keyword))
  return row
}

async function summarize(d) {
  const {thread}=d
  const {plan}=await handle(d.rt,{op:'summary-state',thread})
  const {job}=d.command('stage-summary',{thread,client:'alpha',digest:plan.digest})
  const result=await d.rt.waitSummary(thread,job)
  done(result)
  return result
}

// All selectors after the initial search come from returned citations.
function retrieve(field,keyword,number,batch,id,original) {
  let found,selector,prefix
  return [
    ()=>({search:keyword}),
    ({history})=>{
      found=hit(history,batch.id,id,number,'manager',keyword)
      selector=field==='round'?found.round:found.batch
      return {[field]:selector,offset:0,length:11}
    },
    data=>{
      const page=data[field]
      prefix=page.text
      assert.equal([...prefix].length,11)
      assert.ok(prefix.isWellFormed())
      assert.equal(page.next,11)
      return {[field]:selector,offset:page.next,length:32000}
    },
    data=>{
      const page=data[field]
      assert.ok((prefix+page.text).includes(original))
      assert.ok(page.next==null)
      return {record:found.id}
    },
    ({record})=>{assert.equal(record.text,original)}
  ]
}

test('模拟管家在 100→130 轮两次摘要、跨端往返与重启后自主查第 37 轮纸船和第 95 轮码头',async t=>{
  const launch='启航图案采用折纸船🛶，边线用银灰色。'
  const arrival='停靠场景确定为旧码头，背景有两盏黄灯。'
  const d=project(t,({step,data})=>step==='stage-summary'?'首页的两处场景已讨论，细节略。':
    data.request==='讨论第 95 个画面'?arrival:'收到本轮设计意见。')
  const {thread}=d
  const manager=d.store.thread(thread).manager
  let a,b
  for (let round=1;round<=130;round++) {
    const batch=await d.send(thread,round===37?launch:'讨论第 '+round+' 个画面')
    done(batch)
    if (round===37) a=batch
    if (round===95) b=batch
    if (round===100) {
      const summary=await summarize(d)
      assert.equal(summary.to,80)
      assert.match(summary.steps[0].prompt,/纸船/)
      assert.doesNotMatch(summary.steps[0].prompt,/码头/)
      await d.restart()
    }
  }
  const second=await summarize(d)
  assert.deepEqual([second.from,second.to],[81,110])
  assert.match(second.steps[0].prompt,/码头/)
  assert.doesNotMatch(second.steps[0].prompt,/纸船/)
  assert.equal(d.calls.length,132)
  const absent=/纸船|码头|银灰色|黄灯/
  const view=await transfer(d,'beta','开场画面的图案和配色是怎样的？',
    retrieve('round','启航图案',37,a,a.user,launch),{absent})
  assert.equal(view.covered,110)
  assert.deepEqual(view.rounds,[{from:111,to:130}])
  await d.restart()
  await transfer(d,'alpha','最后靠岸时的画面呢？',
    retrieve('source','停靠场景',95,b,b.answer,arrival),{absent})
  assert.equal(d.store.thread(thread).manager,manager)
  assert.equal(d.calls.filter(c=>c.step==='stage-summary').length,2)
})

test('普通交接因长度省略的中段和未选入首包的记忆允许按需检索',async t=>{
  const d=project(t,()=>'明白。')
  const {thread}=d
  const prefix='帆'.repeat(22000)
  const middle='水位标识定为雾松绿🧭'
  const first=await d.send(thread,prefix+middle+prefix)
  done(first)
  for (let i=0;i<18;i++) d.command('memory-edit',{thread,version:i,action:'add',kind:'fact',
    topic:i?'资料 '+i:'潮汐刻度',text:i?'资料内容 '+i:'刻度采用燕尾纹'})
  const view=await transfer(d,'beta','看板的两处装饰是什么样的？',[
    ()=>({search:'水位标识',memory:'潮汐刻度'}),
    ({history,memory})=>{
      const row=hit(history,first.id,first.user,1,'manager',middle)
      assert.ok(memory.some(entry=>entry.version===1 && entry.text==='刻度采用燕尾纹'))
      return {record:row.id,offset:prefix.length,length:[...middle].length}
    },
    ({record})=>{assert.equal(record.text,middle)}
  ],{absent:/雾松绿|燕尾纹/})
  assert.ok(view.lookup.memory)
  assert.doesNotMatch(view.text,/采用燕尾纹|资料 17/)
  assert.ok(view.missing.length || view.excerpt)
})

test('已有大量规则时，管家主动按主题检索仍能找到获准的早期事实',async t=>{
  const d=project(t,()=>'已收悉。')
  const {thread}=d
  d.command('memory-edit',{thread,version:0,action:'add',kind:'fact',topic:'潮位图例',text:'采用双尾鱼纹'})
  for (let i=1;i<=13;i++) d.command('memory-edit',{thread,version:i,action:'add',kind:'rule',
    topic:'样式规则 '+i,text:'段间留白为 '+i+' 号'})
  done(await d.send(thread,'先确认设计规范'))
  await transfer(d,'beta','图中用的是什么符号？',[
    ()=>({memory:'潮位图例'}),
    ({memory})=>{assert.ok(memory.some(m=>m.version===1 && m.text==='采用双尾鱼纹'))}
  ],{absent:/双尾鱼纹/})
})

const research={action:'plan',tasks:[{id:'probe',kind:'read',role:'核对员',brief:'核对用词'}]}
function seed({step,data}) {
  if (step==='manager') return data.request==='草案记号是兰亭'?research:'已收到。'
  if (step==='read') return {summary:'兰亭批注',details:'兰亭内部编号五号'}
  if (step==='close') return {answer:'沿用兰亭方案。',memory:'兰亭方案已确认'}
}

async function denied(d,thread,client,request,asAssistant=false) {
  const start=d.calls.length
  d.reply=({step})=>step==='inspect'?'不应收到材料':asAssistant && step==='manager'?research:
    {action:'inspect',...request}
  const result=await d.send(thread,'整理设计背景',client)
  assert.equal(result.state,'blocked',JSON.stringify(request))
  assert.deepEqual(d.calls.slice(start).map(c=>c.step),asAssistant?['manager','read']:['manager'])
  assert.doesNotMatch(d.calls.slice(start).map(c=>c.input).join(''),/兰亭/)
}

for (const mode of ['edited','none','recent']) {
  test('明确限制 '+mode+' 后首轮取材、按编号回查、重启与切回均不能恢复排除材料',async t=>{
    const d=project(t,seed)
    const {thread}=d
    const old=await d.send(thread,'草案记号是兰亭')
    done(old)
    for (let i=2;i<=5;i++) done(await d.send(thread,'后续讨论 '+i))
    const empty=[
      ()=>({search:'兰亭',memory:'兰亭'}),
      ({history,memory})=>{assert.deepEqual(history,[]);assert.deepEqual(memory,[])}
    ]
    const restriction=mode==='edited'?{edited:'新背景只讨论导航'}:{range:mode}
    const first=await transfer(d,'beta','上个设计怎么样？',empty,{...restriction,absent:/兰亭/})
    if (mode==='recent') assert.deepEqual(first.rounds,[{from:3,to:5}])
    await d.restart()
    for (const request of [{record:old.answer},{receipt:old.tasks[0].call},{source:old.id},{round:1}])
      await denied(d,thread,'beta',request)
    await transfer(d,'alpha','延续上一版',empty,{absent:/兰亭/})
    assert.equal(d.store.entry(old.user).input,'草案记号是兰亭')
  })
}

test('只交接最近问答时，选中的轮次可查，未递交的助手和记忆在切回后仍受限',async t=>{
  const d=project(t,({step})=>step==='manager'?research:step==='read'?{summary:'核验编号为沙鸥'}:
    {answer:'已完成核验。',memory:'第三个内部代号是红树林'})
  const old=await d.send(d.thread,'检查语句')
  done(old)
  const checks=[
    ()=>({round:1,memory:'红树林',search:'沙鸥'}),
    ({round,memory,history})=>{
      assert.match(round.text,/检查语句/)
      assert.match(round.text,/已完成核验/)
      assert.doesNotMatch(round.text,/沙鸥|红树林/)
      assert.deepEqual(memory,[])
      assert.deepEqual(history,[])
    }
  ]
  await transfer(d,'beta','先讨论文字',checks,{range:'recent',absent:/沙鸥|红树林/})
  await d.restart()
  await transfer(d,'alpha','恢复讨论',checks,{absent:/沙鸥|红树林/})
  await denied(d,d.thread,'alpha',{receipt:old.tasks[0].call})
})

test('历史助手回执原文变化后，按编号、批次或关键词都不能取回未经核验的材料',async t=>{
  const d=project(t,seed)
  const old=await d.send(d.thread,'草案记号是兰亭')
  done(old)
  done(await d.send(d.thread,'接手设计','beta'))
  const id=old.tasks[0].call
  d.store.exec('UPDATE original SET output=? WHERE id=?',JSON.stringify({summary:'被更换的草案批注'}),id)
  for (const request of [{receipt:id},{record:id},{source:old.id},{search:'草案批注'}])
    await denied(d,d.thread,'beta',request)
})

test('按检索游标继续翻页，同词多轮不重不漏且排除本轮',async t=>{
  const d=project(t,()=>'收悉。')
  const ids=[]
  for (let i=1;i<=15;i++) {
    const old=await d.send(d.thread,'归档编号 '+i)
    done(old)
    ids.unshift(old.user)
  }
  await transfer(d,'beta','归档编号最早一项是什么？',[
    ()=>({search:'归档编号'}),
    ({history,nextSearch})=>{
      assert.deepEqual(history.map(h=>h.id),ids.slice(0,12))
      assert.equal(nextSearch,ids[11])
      return {search:'归档编号',before:nextSearch}
    },
    ({history,nextSearch})=>{
      assert.deepEqual(history.map(h=>h.id),ids.slice(12))
      assert.ok(nextSearch==null)
    }
  ])
})

test('跨端按需查询已送达的助手补话、只读依据和写入回执，不能获得角色提示或文件提案',async t=>{
  const gate=barrier()
  const noteText='标注示例请选白鹭。'
  const extra='附带依据为苇岸编号七。'
  const d=project(t,async({step,signal,data})=>{
    if (step==='manager') return {action:'plan',tasks:[...research.tasks,
      {id:'author',kind:'write',role:'作者',brief:'准备样稿',depends:['probe']}]}
    if (step==='read') {
      await gate.hold(signal)
      return {summary:'核对结果为芦苇岸线。',details:extra}
    }
    if (step==='write') return {summary:'作者已整理灯塔段落。',files:[{path:'draft.txt',text:'仅写入副本的正文标识'}]}
    if (step==='review') return {verdict:'pass',summary:'已核对当前版本。'}
    if (step==='close') return {answer:'已完成交付。',receipt:data.delivery.receipt,memory:''}
  },{steer:async()=>{}})
  const sent=d.command('send',{thread:d.thread,client:'alpha',text:'制作临时样稿'})
  assert.equal(await Promise.race([gate.reached.then(()=>true),d.rt.wait(sent.batch).then(b=>b.error??false)]),true)
  const note=d.command('note',{...sent,actor:'probe',attempt:1,text:noteText})
  gate.release()
  const ready=await d.rt.wait(sent.batch)
  assert.equal(ready.state,'approval',ready.error)
  d.command('approve',{...sent,revision:ready.proposal.revision})
  const old=await d.rt.wait(sent.batch)
  done(old)
  assert.equal(old.notes.find(item=>item.id===note.note).status,'delivered')
  await d.restart()
  const [reader,author]=old.tasks
  const start=d.calls.length
  await transfer(d,'beta','上次核对和写作分别有什么结论？',[
    ()=>({search:'白鹭'}),
    ({history})=>({record:hit(history,old.id,note.note,1,'probe','白鹭').id}),
    ({record})=>{assert.equal(record.text,noteText);return {search:'芦苇岸线'}},
    ({history})=>({receipt:hit(history,old.id,reader.call,1,'probe','芦苇岸线').id}),
    ({receipt})=>{assert.match(receipt.text,/芦苇岸线/);assert.ok(receipt.text.includes(extra));return {search:'灯塔段落'}},
    ({history})=>({receipt:hit(history,old.id,author.call,1,'author','灯塔段落').id}),
    ({receipt})=>{assert.match(receipt.text,/灯塔段落/);return {source:old.id}},
    ({source})=>{assert.match(source.text,/制作临时样稿/);assert.match(source.text,/已完成交付/)}
  ],{absent:/白鹭|苇岸编号|芦苇岸线|灯塔段落|仅写入副本的正文标识/})
  const packets=d.calls.slice(start+1).map(c=>JSON.stringify(wire(c))).join('\n')
  assert.doesNotMatch(packets,/仅写入副本的正文标识|你是开发助手|你是只读助手|你是独立审查助手|"files":\[/)
})

const writePlan={action:'plan',tasks:[{id:'author',kind:'write',role:'作者',brief:'准备临时样稿'}]}
function writePage(attempt) {
  return {summary:'校样版本 '+attempt,files:[{path:'page.txt',text:'仅在工程中呈现的校样 '+attempt}]}
}

test('旧审查仍可追溯，只有通过复审的版本可作为当前回执引用',async t=>{
  const d=project(t,({step,data})=>{
    if (step==='manager') return writePlan
    if (step==='write') return writePage(data.attempt)
    if (step==='review') return data.attempt===1?
      {verdict:'return',authors:['author'],summary:'检查依据初稿需修订'}:
      {verdict:'pass',summary:'检查依据修订后通过'}
    if (step==='close') return {answer:'样稿已核验。',receipt:data.delivery.receipt,memory:''}
  })
  const draft=await d.send(d.thread,'制作样稿')
  assert.equal(draft.state,'approval',draft.error)
  const [first,last]=draft.reviews
  d.command('approve',{thread:d.thread,batch:draft.id,revision:draft.proposal.revision})
  done(await d.rt.wait(draft.id))
  await transfer(d,'beta','两版审查意见有什么区别？',[
    ()=>({search:'检查依据',actor:'review',kind:'receipt'}),
    ({history})=>{
      assert.deepEqual(history.map(h=>[h.id,h.current]),[[last.call,true],[first.call,false]])
      return {record:first.call}
    },
    ({record})=>{
      assert.equal(record.current,false)
      assert.equal(record.revision,first.revision)
      assert.equal(record.verdict,'return')
      return {receipt:last.call}
    },
    ({receipt})=>{
      assert.equal(receipt.current,true)
      assert.equal(receipt.revision,last.revision)
      assert.equal(receipt.verdict,'pass')
    }
  ],{absent:/初稿需修订|修订后通过/})
  await denied(d,d.thread,'beta',{receipt:first.call})
})

test('T05 后原管家可核对旧依据，代收尾客户端不继承该权利，也不重发写入',async t=>{
  const d=project(t,seed)
  const {thread}=d
  const old=await d.send(thread,'草案记号是兰亭')
  done(old)
  d.command('permission',{thread,permission:'confirm',collaborators:['beta']})
  d.reply=({step,client,data})=>{
    if (step==='manager') return writePlan
    if (step==='write') return writePage(data.attempt)
    if (step==='review') return {verdict:'pass',summary:'核对通过'}
    if (step==='close') return {action:'inspect',record:old.answer}
    if (step==='inspect' && client==='alpha') throw new Error('模拟原管家中断')
    return {answer:'代收尾不应获取旧材料',memory:''}
  }
  const draft=await d.send(thread,'准备新文件')
  assert.equal(draft.state,'approval',draft.error)
  const args={thread,batch:draft.id,revision:draft.proposal.revision}
  d.command('approve',args)
  const pending=await d.rt.wait(draft.id)
  assert.equal(pending.state,'memory-pending')
  assert.equal(wire(d.calls.at(-1)).record.text,'沿用兰亭方案。')
  d.command('finish',{...args,client:'beta'})
  const refused=await d.rt.wait(draft.id)
  assert.equal(refused.state,'memory-pending')
  const other=d.calls.filter(c=>c.client==='beta')
  assert.deepEqual(other.map(c=>c.step),['close'])
  assert.doesNotMatch(other[0].input,/兰亭/)
  assert.equal(d.store.publication(draft.id).state,'verified')
  assert.equal(d.store.events(thread,0).filter(e=>e.kind==='verified').length,1)
})

test('项目管家不能按编号读取其他项目，助手也不能检索所属项目的历史与记忆',async t=>{
  const d=project(t,seed)
  const old=await d.send(d.thread,'草案记号是兰亭')
  done(old)
  const other=d.command('practice',{client:'alpha'}).thread
  const ids=[{record:old.user},{receipt:old.tasks[0].call},{source:old.id}]
  for (const request of ids) await denied(d,other,'alpha',request)
  for (const request of [...ids,{round:1},{search:'兰亭'},{memory:'兰亭'}])
    await denied(d,d.thread,'alpha',request,true)
})
