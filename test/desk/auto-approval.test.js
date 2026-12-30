import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync,writeFileSync,existsSync,statSync } from 'node:fs'
import { join } from 'node:path'
import {desk,barrier} from './fixtures.js'
import {viewBatch} from '../../src/desk/views.js'

const approve=data=>({verdict:'approve',revision:data.revision,summary:'符合本轮小型页面需求'})
function fixture(t,{answer=approve,path='index.html',text='<h1>海边</h1>',mode='ai',archive=false}={}) {
  const d=desk(t,({step,data,signal})=>{
    if(step==='manager')return {action:'work',summary:'创建本地演示',files:[{path,text}],submit:true}
    if(step==='gate')return answer(data,signal,d)
    if(step==='close')return {receipt:data.delivery.receipt,answer:'写入完成'}
    throw new Error('出现多余阶段 '+step)
  },{archive})
  const thread=d.project()
  if(mode)d.command('permission',{thread,permission:'confirm',approvalMode:mode,collaborators:[]})
  const file=join(d.path,path)
  return {d,thread,file,run:()=>d.send(thread,'创建海边演示')}
}

test('独立 AI 审批使用版本、用户目标、原件及候选，审批与提交各一次，重启不复写',async t=>{
  const {d,thread,file,run}=fixture(t,{archive:true})
  const b=await run()
  assert.equal(b.state,'done',b.error||b.aiApproval?.reason)
  assert.equal(readFileSync(file,'utf8'),'<h1>海边</h1>')
  assert.deepEqual(d.calls.map(c=>c.step),['manager','gate','close'])
  const calls=d.calls
  assert.notEqual(calls[0].id,calls[1].id)
  assert.equal(calls[1].data.request,'创建海边演示')
  assert.equal(calls[1].data.files[0].previous,null)
  assert.equal(calls[1].data.files[0].proposed,'<h1>海边</h1>')
  assert.equal(b.decision.method,'ai')
  assert.equal(b.decision.revision,b.approver.input)
  assert.equal(b.verified.revision,b.proposal.revision)
  assert.equal(viewBatch(d.rt,b).roles.at(-1).tokens,17)
  assert.equal(viewBatch(d.rt,b).metrics.tokens,51)
  const ino=statSync(file).ino
  await d.restart()
  assert.equal(d.store.thread(thread).approvalMode,'ai')
  assert.throws(()=>d.command('approve',{thread,batch:b.id,revision:b.proposal.revision}))
  assert.equal(statSync(file).ino,ino)
  assert.equal(d.store.publication(b.id).state,'verified')
})

for(const [label,answer] of [
  ['版本不符',()=>approve({revision:'wrong'})],
  ['回复为普通文本',()=>'可以'],
  ['要求查询工程',()=>({action:'inspect',files:['index.html']})],
  ['明确反对',x=>({...approve(x),verdict:'reject'})],
  ['不确定',x=>({...approve(x),verdict:'manual'})],
  ['审批超时',()=>{throw new Error('超时')}],
  ['回复包含其他动作',x=>({...approve(x),submit:true})],
  ['原始需求变化',(x,s,d)=>{d.store.exec("UPDATE original SET input='需求已更改' WHERE kind='user'");return approve(x)}]
])test('AI 审批转人工 · '+label,async t=>{
  const {d,file,run}=fixture(t,{answer})
  const b=await run()
  assert.equal(b.state,'approval',b.error)
  assert.equal(b.aiApproval.status,'manual')
  assert.ok(!existsSync(file))
  assert.equal(d.calls.length,2)
  assert.equal(d.store.publication(b.id),undefined)
})

test('配置变更不自动批准，默认项目也不调用审批模型',async t=>{
  for (const options of [{path:'package.json',text:'{}'},{path:'vite.config.js',text:'export default {}'},{mode:null}]) {
    const {d,run,file}=fixture(t,options)
    const b=await run()
    assert.equal(b.state,'approval',b.error)
    assert.equal(d.calls.length,1)
    assert.equal(existsSync(file),false)
  }
  const {d,thread}=fixture(t)
  assert.throws(()=>d.command('permission',{thread,permission:'read',approvalMode:'ai',collaborators:[]}))
  assert.throws(()=>d.command('permission',{thread,permission:'confirm',approvalMode:'trust',collaborators:[]}))
})
test('AI 审批等待中不能批准另一版本，用户停止优先，始终不写',async t=>{
  const gate=barrier()
  const {d,thread,file,run}=fixture(t,{answer:async (x,s)=>{await gate.hold(s);return approve(x)}})
  const result=run()
  await gate.reached
  const b=d.store.active(thread)
  assert.equal(b.state,'assessing')
  assert.throws(()=>d.command('approve',{thread,batch:b.id,revision:b.proposal.revision}))
  d.command('stop',{thread,batch:b.id})
  gate.release()
  assert.equal((await result).state,'stopped')
  assert.ok(!existsSync(file))
})
test('审批时原件被用户更新，自动授权重验失败，手工确认也不得覆盖',async t=>{
  const {d,file,run}=fixture(t,{answer:(x,s,d)=>{writeFileSync(join(d.path,'index.html'),'用户版本');return approve(x)}})
  const b=await run()
  assert.equal(b.state,'approval',b.error)
  assert.equal(readFileSync(file,'utf8'),'用户版本')
  assert.throws(()=>d.command('approve',{thread:b.thread,batch:b.id,revision:b.proposal.revision}))
})
test('AI 审批中断后保留人工确认入口，不会后台补发',async t=>{
  const gate=barrier()
  const {d,file,thread,run}=fixture(t,{answer:async (x,s)=>{await gate.hold(s);return approve(x)}})
  const result=run()
  await gate.reached
  await d.restartFromSnapshot()
  await result
  const b=d.store.active(thread)
  assert.equal(b.state,'approval')
  assert.equal(b.aiApproval.status,'manual')
  assert.ok(!existsSync(file))
  assert.equal(d.calls.length,2)
})

test('审批中服务中断，重启后转人工，无重复模型请求，允许用户只批准现有版本',async t=>{
  const gate=barrier()
  const {d,file,thread,run}=fixture(t,{answer:async(x,s)=>{await gate.hold(s);return approve(x)}})
  const running=run()
  // The in-flight object belongs to the pre-restart Runtime.
  running.catch(()=>{})
  await gate.reached
  const id=d.store.active(thread).id
  await d.restartFromSnapshot()
  const b=d.store.batch(id)
  assert.equal(b.state,'approval')
  assert.equal(b.aiApproval.status,'manual')
  assert.equal(b.approver.status,'interrupted')
  assert.ok(!existsSync(file))
  assert.equal(d.calls.length,2)
  d.command('approve',{thread,batch:id,revision:b.proposal.revision})
  assert.equal((await d.rt.wait(id)).state,'done')
  assert.ok(existsSync(file))
  assert.equal(d.calls.filter(x=>x.step==='gate').length,1)
})

