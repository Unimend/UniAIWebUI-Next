import {test} from 'node:test'
import assert from 'node:assert/strict'
import {barrier,desk} from './fixtures.js'
import {handle} from '../../src/desk/views.js'
import {createGlobalSearch} from '../../web/desk/global-search.js'

const search=(d,query='',options={})=>handle(d.rt,{op:'global-search',query,...options})
const details=(d,item,query='')=>handle(d.rt,{op:'global-record',query,
  thread:item.thread,batch:item.batch,id:item.id,proof:item.proof})
const active=batch=>assert.equal(batch.state,'done',batch.error)

test('全局搜索涵盖项目与独立对话，支持多词、不完整词、全半角、分隔符、角色和时间',async t=>{
  const d=desk(t,({step})=>step==='chat'?'独立版 试验':{answer:'完整的山-间-小-屋 🌊 ＧＰＴ 观点'})
  const thread=d.project()
  const project=await d.send(thread,'给一个有星空的山间小屋命名')
  const chat=await d.send(undefined,'我在独立对话里看到山间小屋')
  active(project);active(chat)
  const current=d.store.cursor(),calls=d.calls.length
  assert.deepEqual((await search(d,'山间小')).items.map(x=>x.id),[chat.user,project.answer,project.user])
  const found=await search(d,'GPT 小屋')
  assert.equal(found.items.length,1)
  const row=found.items[0]
  assert.equal(row.role,'manager')
  assert.deepEqual(row.spans.map(([a,b])=>row.snippet.slice(a,b)),['小-屋','ＧＰＴ'])
  assert.equal((await details(d,row,'GPT 小屋')).text,'完整的山-间-小-屋 🌊 ＧＰＴ 观点')
  assert.equal((await search(d,'山间小屋',{scope:'chat'})).items[0].thread,chat.thread)
  assert.deepEqual((await search(d,'',{scope:'project',role:'user'})).items.map(x=>x.id),[project.user])
  assert.deepEqual((await search(d,'',{role:'assistant'})).items.map(x=>x.id),[chat.answer])
  assert.deepEqual((await search(d,'',{thread})).items.map(x=>x.id),[project.answer,project.user])
  assert.equal((await search(d,'星空',{until:'2000-01-01'})).items.length,0)
  assert.equal((await search(d,'星空',{since:'2000-01-01'})).items.length,1)
  assert.equal(d.store.cursor(),current)
  assert.equal(d.calls.length,calls)
  assert.equal((await handle(d.rt,{op:'search',thread,query:'独立版'})).length,0)
  await d.restart()
  assert.equal((await search(d,'山间小屋')).items.length,3)
})

test('搜索只展示公开原文，排除模型输入、隐藏操作、工程副本、记忆正文与失效答复',async t=>{
  const d=desk(t,({step})=>{
    if(step==='manager') return {action:'inspect',folder:''}
    if(step==='inspect') return {action:'answer',answer:'公开回复',memory:{topic:'隐藏主题',text:'隐藏正文',kind:'fact'}}
  })
  const b=await d.send(d.project(),'公开问题')
  active(b)
  const answer=d.store.entry(b.answer)
  assert.ok(answer.input.length>0)
  d.store.exec('UPDATE original SET input=? WHERE id=?','隐藏提示',b.answer)
  d.store.add(b,'manager','progress','','','隐藏进度')
  const hidden=await search(d,'隐藏')
  assert.deepEqual(hidden.items,[])
  const reply=(await search(d,'公开回复')).items[0]
  assert.equal(reply.id,b.answer)
  assert.doesNotMatch(JSON.stringify(await details(d,reply)),/隐藏|memory|action|inspect/)
  await assert.rejects(details(d,{...reply,thread:'不同项目'}),/记录已变化/)
  await assert.rejects(details(d,{...reply,batch:'不同批次'}),/记录已变化/)
  await assert.rejects(details(d,{...reply,proof:'失效的凭证'}),/记录已变化/)
  d.store.change(b.answer,answer.output,{...answer.meta,superseded:true})
  await assert.rejects(details(d,reply),/记录已变化/)
  assert.equal((await search(d,'公开回复')).items.length,0)
})

test('助手只公开已接收的回执，定向补话按送达状态列出，损坏回执不被误读',async t=>{
  const gate=barrier()
  const d=desk(t,async({step,signal})=>{
    if(step==='manager')return {action:'plan',tasks:[{id:'reader',role:'资料顾问',kind:'read',brief:'隐藏任务材料'}]}
    if(step==='read') {await gate.hold(signal);return {summary:'未采用草稿'}}
    if(step==='supplement')return {summary:'助手决定',details:'保留结论依据'}
    if(step==='close')return {answer:'已经采纳'}
  })
  const thread=d.project()
  const command=d.command('send',{thread,client:'alpha',text:'处理报告'})
  await gate.reached
  const note=d.command('note',{...command,actor:'reader',attempt:1,text:'补话标志'})
  gate.release()
  const b=await d.rt.wait(command.batch)
  active(b)
  const hits=(await search(d,'',{role:'note'})).items
  assert.equal(hits.length,1)
  assert.equal(hits[0].id,note.note)
  assert.equal(hits[0].status,'delivered')
  assert.equal(hits[0].recipient,'资料顾问')
  const [receipt]=(await search(d,'依据',{role:'assistant'})).items
  assert.equal(receipt.job,'资料顾问')
  assert.equal((await details(d,receipt)).text,'助手决定\n保留结论依据')
  assert.equal((await search(d,'隐藏')).items.length,0)
  assert.equal((await search(d,'未采用草稿')).items.length,0)
  d.store.exec("UPDATE original SET output='受损回执' WHERE id=?",receipt.id)
  assert.equal((await search(d,'受损')).items.length,0)
  await assert.rejects(details(d,receipt),/记录已变化/)
})

test('按原文编号翻页，即使时间相同、期间有新消息、无命中超过扫描窗口也不重复和遗漏',async t=>{
  const d=desk(t,()=>({answer:'答复'}))
  const thread=d.project()
  const b=await d.send(thread,'唯一开头')
  active(b)
  d.store.lock(()=>{
    for(let i=0;i<145;i++){
      const batch={thread,id:'batch-'+i,created:1234,state:'done'}
      d.store.save(batch,'seed')
      batch.user=d.store.add(batch,'manager','user','关键词 第'+i+'条')
      d.store.save(batch,'seed')
    }
    d.store.exec('UPDATE original SET created=?',new Date(2026,11,30,23,59,59).valueOf())
  })
  const opts={limit:12,since:'2026-12-30',until:'2026-12-30'}
  let page=await search(d,'关键词',opts)
  const ids=page.items.map(x=>x.id)
  active(await d.send(thread,'关键词 新消息'))
  while(page.next) {
    page=await search(d,'关键词',{...opts,before:page.next})
    ids.push(...page.items.map(x=>x.id))
  }
  assert.equal(new Set(ids).size,145)
  assert.equal(ids.length,145)
  assert.deepEqual(ids,ids.toSorted((a,b)=>b-a))
  assert.equal((await search(d,'唯一开头')).items[0].id,b.user)
})

test('搜索支持附件名称和长文本定位，消息外的附件内容、摘要与路径不回传',async t=>{
  const d=desk(t,()=>({answer:'答复'}))
  const text='⭐'.repeat(1800)+'边界关键词🌊波浪'
  const b=await d.send(d.project(),text)
  active(b)
  d.store.exec('UPDATE original SET meta=? WHERE id=?',
    JSON.stringify({attachments:[{name:'方案设计图.png',digest:'隐藏校验',data:'隐藏内容'}]}),b.user)
  const [item]=(await search(d,'边界关键词')).items
  assert.equal(item.id,b.user)
  assert.ok(item.snippet.isWellFormed())
  assert.ok(item.snippet.length<200)
  const [a,b1]=item.spans[0]
  assert.equal(item.snippet.slice(a,b1),'边界关键词')
  const doc=await details(d,item,'方案设计图')
  assert.ok(doc.text.includes(text))
  assert.ok(doc.text.includes('方案设计图.png'))
  assert.doesNotMatch(JSON.stringify(doc),/隐藏/)
  assert.equal((await search(d,'隐藏')).items.length,0)
  assert.equal((await search(d,'设计图')).items[0].id,b.user)
})

test('检索参数校验，原生提示和 SQL 通配符不参与匹配',async t=>{
  const d=desk(t,()=>({answer:'答复'}))
  active(await d.send(d.project(),'聊天内容'))
  for(const opt of [{since:'2026-02-30'},{since:'2026-04-01',until:'2026-03-01'},{before:-1},{limit:0},{limit:41},
    {role:'constructor'},{thread:40},{query:5},{scope:'everything'},{extra:'no'},{query:'word'.repeat(100)}])
    await assert.rejects(search(d,'',opt))
  for(const key of ['%','%_','用户审批变更正式工程',"x' OR '1'='1"])assert.equal((await search(d,key)).items.length,0)
})

// Test the real controller with a minimal in-memory dialog. Its data source
// cannot open another tab, trigger a provider or touch browser storage.
const hit={id:81,thread:'sample',batch:'run',proof:'version',role:'assistant',job:'<b>助手</b>',
  project:true,title:'<i>工程</i>',created:1234,snippet:'旧<script>首次</script>',spans:[[9,11]]}
function fakeDialog(t,respond) {
  const prev=globalThis.document,calls=[],opened=[],drawers=[]
  let selected,focus,closed
  const ui={}
  function add(id,value=''){
    const attr=new Map()
    return ui[id]={value,innerHTML:'',scrollTop:0,dataset:{},focus(){focus=id},select(){focus=id},
      querySelector:key=>key==='mark'?null:ui['gs-hit'],querySelectorAll:()=>[ui['gs-hit']],
      hasAttribute:k=>attr.has(k),setAttribute:(k,v)=>attr.set(k,v),removeAttribute:k=>attr.delete(k),
      insertAdjacentHTML(_,value){this.innerHTML+=value},replaceChildren(){this.innerHTML=''},
      addEventListener:(type,handler)=>{if(type==='close')closed=handler},remove(){delete ui[id]}}
  }
  add('modal');add('dialog-error');add('gs-hit')
  globalThis.document={getElementById:key=>ui[key],body:{classList:{remove(){}}}}
  t.after(()=>{if(!prev)delete globalThis.document;else globalThis.document=prev})
  const ctrl=createGlobalSearch({
    api:async(op,args)=>{calls.push({op,...args});return respond(op,args)},
    showModal(kind,title,html) {
      ui.modal.open=true
      ui.modal.dataset.kind=kind
      assert.equal(title,'搜索对话')
      assert.ok(!html.includes('<i>工程</i>'))
      for(const [,id] of html.matchAll(/ id="([^"]+)"/g))add(id,['gs-role','gs-thread','gs-time'].includes(id)?'all':'')
    },
    threads:()=>[{id:hit.thread,title:hit.title,path:'mock'}],
    current:()=>selected,
    select:id=>{selected={id};opened.push(id);ui.modal.open=false;closed()},
    side:(title,html)=>drawers.push({title,html})
  })
  return {ui,opened,calls,drawers,open:ctrl.open,focus:()=>focus,close(){ui.modal.open=false;closed()},
    act:(op,id=hit.id)=>ctrl.act({dataset:{op,id:String(id)}})}
}
test('全局搜索弹窗保留筛选、分页、列表位置，完整原文安全高亮，选择所属对话后可定位早期记录',async t=>{
  const view=fakeDialog(t,(op,req)=>op==='global-record'?{...hit,text:hit.snippet}:
    req.before?{items:[{...hit,id:45}]}:{items:[hit],next:hit.id})
  await view.open()
  const {ui}=view
  assert.equal(view.focus(),'gs-query')
  const out=ui['gs-results']
  assert.match(out.innerHTML,/&lt;script&gt;<mark>首次<\/mark>&lt;\/script&gt;/)
  assert.doesNotMatch(out.innerHTML,/<script>|<b>助手|<i>工程/)
  ui['gs-query'].value='首次'
  ui['gs-thread'].value='id:sample'
  ui['gs-role'].value='assistant'
  ui['gs-time'].value='range'
  ui['gs-from'].value='2025-03-17'
  ui['gs-to'].value='2025-03-19'
  ui['gs-time'].onchange()
  await new Promise(resolve=>setImmediate(resolve))
  await view.act('global-more')
  assert.deepEqual(view.calls.at(-1),{op:'global-search',thread:'sample',role:'assistant',query:'首次',
    before:81,since:'2025-03-17',until:'2025-03-19'})
  assert.match(out.innerHTML,/data-id="45"/)
  out.scrollTop=79
  ui['gs-shell'].onkeydown({key:'ArrowDown',target:ui['gs-query'],preventDefault(){}})
  assert.equal(view.focus(),'gs-hit')
  await view.act('global-detail')
  assert.deepEqual(view.calls.at(-1),{op:'global-record',query:'首次',id:81,thread:'sample',batch:'run',proof:'version'})
  assert.ok(ui['gs-body'].hidden)
  assert.match(ui['gs-detail'].innerHTML,/<mark>首次<\/mark>/)
  assert.doesNotMatch(ui['gs-detail'].innerHTML,/<script>|<b>助手|<i>工程/)
  out.scrollTop=0
  ui['gs-shell'].onkeydown({key:'Escape',preventDefault(){}})
  assert.ok(!ui['gs-body'].hidden)
  assert.equal(out.scrollTop,79)
  await view.act('global-detail')
  await view.act('global-thread')
  assert.deepEqual(view.opened,['sample'])
  assert.equal(view.drawers[0].title,'原文 #81')
  assert.match(view.drawers[0].html,/<mark>首次<\/mark>/)
})

test('迟到的搜索与详情不覆盖新查询，不会在关闭后打开原文',async t=>{
  const gate=Promise.withResolvers(),pending=Promise.withResolvers()
  let n=0
  const modal=fakeDialog(t,op=>op==='global-record'?pending.promise:++n===1?gate.promise:{items:[hit]})
  const prior=modal.open()
  await modal.act('global-reset')
  gate.resolve({items:[]})
  await prior
  assert.match(modal.ui['gs-results'].innerHTML,/首次/)
  const detail=modal.act('global-detail')
  modal.close()
  pending.resolve({...hit,text:hit.snippet})
  await detail
  assert.deepEqual(modal.opened,[])
  assert.equal(modal.ui['gs-detail'].innerHTML,'')
})
