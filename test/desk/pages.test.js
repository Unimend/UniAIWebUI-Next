import test from 'node:test'
import assert from 'node:assert/strict'
import { handle } from '../../src/desk/views.js'
import { Ledger } from '../../src/desk/ledger.js'
import { schedule } from '../../web/desk/ui.js'
import { desk } from './fixtures.js'

test('同一毫秒写入 251 条历史，向前分页时有新请求，所有旧条目仍能按序取回',async t=>{
  const d=desk(t)
  const thread=d.project()
  const store=d.store
  store.lock(()=>{
    for(let i=1;i<=251;i++){
      const b={id:'row'+i,thread,state:'done',created:1,tasks:[],notes:[],reviews:[]}
      store.save(b,'done')
    }
  })
  const state=await handle(d.rt,{op:'state',thread})
  assert.equal(state.more,true)
  assert.equal(state.batches.length,30)
  assert.equal(state.batches.at(-1).id,'row251')
  await d.send(thread,'新消息','local')
  let page=state
  const ids=state.batches.map(b=>b.id)
  while(page.more) {
    page=await handle(d.rt,{op:'older',before:ids[0],thread})
    assert.ok(page.batches.length)
    ids.unshift(...page.batches.map(b=>b.id))
    assert.ok(ids.length<252)
  }
  assert.deepEqual(ids,Array.from({length:251},(_,n)=>'row'+(n+1)))
  const other=await d.send(null,'新的对话','local')
  await assert.rejects(handle(d.rt,{op:'older',before:other.id,thread}),/历史记录/)
})

test('只读库无法写入，存档接口拒绝发消息、读磁盘与跨库查询',async t=>{
  const d=desk(t)
  const read=new Ledger(d.store.root,{readOnly:true})
  t.after(()=>read.close())
  assert.throws(()=>read.exec('DELETE FROM threads'),/readonly/)
  const thread=d.project()
  for (const op of ['command','pick','file','list','reveal','lookup','proof','state','record']) {
    await assert.rejects(handle(d.rt,{op:'proof',body:{op,thread}}),/只允许读取/)
  }
  assert.equal(d.calls.length,0)
})

test('并发时长按区间并集计算，排除未完成和空闲的时间',()=>{
  const jobs=[{started:20,ended:40},{started:10,ended:30},{started:25,ended:35},{started:60,ended:71}]
    .map(j=>({...j,status:'done'}))
  const result=schedule([...jobs,{started:0,ended:100,status:'failed'}])
  assert.equal(result.rows.length,4)
  assert.equal(result.span,61)
  assert.equal(result.total,61)
  assert.equal(result.busy,41)
  assert.equal(result.overlap,20)
  assert.equal(schedule(jobs.slice(0,1)),null)
})
