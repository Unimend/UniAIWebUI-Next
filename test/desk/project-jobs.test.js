import test from 'node:test'
import assert from 'node:assert/strict'
import {existsSync,readFileSync} from 'node:fs'
import {join} from 'node:path'
import {randomUUID} from 'node:crypto'
import {desk,barrier} from './fixtures.js'
import {handle,viewBatch} from '../../src/desk/views.js'
import {manualReason} from '../../src/executor/approval-proof.js'

function enabled(d){
  const thread=d.project()
  d.command('permission',{thread,permission:'confirm',approvalMode:'ai',projectTools:true,collaborators:[]})
  return thread
}
const finish=data=>({receipt:data.delivery.receipt,answer:'已完成并核验'})
const pass=data=>({verdict:'approve',revision:data.revision,summary:'当前文件已检查'})
const create={action:'work',summary:'生成候选',files:[{path:'index.html',text:'<h1>岛</h1>'}],tools:['browser'],browserSteps:[{click:'开始',expect:'暂停'}]}
const submit={action:'work',summary:'核对交付',submit:true}
const success={ok:true,output:'检查通过 <script>test</script>',hash:'abc',exitCode:0}

test('手动工程操作只执行一次，不能唤醒模型，取消及重启均不重试',async t=>{
  const d=desk(t,()=>assert.fail('不应访问模型'))
  const thread=d.project()
  const waiting=barrier()
  let count=0
  d.rt.projectJobs.runner=async opts=>{count++;await waiting.hold(opts.signal);return success}
  const command={op:'project-run',key:randomUUID(),thread,tool:'test'}
  const {job}=d.rt.command(command)
  await waiting.reached
  const running=d.rt.projectJobs.active.get(thread).promise
  assert.equal(d.rt.command(command).replay,true)
  assert.equal((await handle(d.rt,{op:'state',thread})).toolRunning,true)
  assert.throws(()=>d.command('send',{thread,client:'alpha',text:'冲突'}),/工程工具/)
  assert.throws(()=>d.command('project-run',{thread,tool:'build'}),/等待/)
  assert.throws(()=>d.command('cancel-tool',{thread,job:'old'}))
  d.command('cancel-tool',{thread,job})
  await running
  assert.equal(count,1)
  assert.equal(d.rt.projectJobs.inspect(thread).jobs[0].state,'stopped')
  assert.equal(d.calls.length,0)
  await d.restart()
  assert.equal(d.rt.command(command).replay,true)
  assert.equal(d.rt.projectJobs.inspect(thread).jobs[0].state,'stopped')
  assert.equal(d.rt.projectJobs.active.size,0)
})

test('手动操作只接受已列出动作，联网授权仅一次，预览地址不会落入数据库',async t=>{
  const d=desk(t,()=>assert.fail())
  const thread=d.project()
  const args=[]
  let closed=0
  const url='http://127.0.0.1:9999/?preview='+'a'.repeat(32)
  d.rt.projectJobs.runner=async opts=>{
    args.push([opts.tool,opts.online])
    return {...success,...(opts.tool==='preview'?{preview:{url,expiresAt:Date.now()+60000,async close(){closed++}}}:{})}
  }
  for(const item of [{tool:'exec'},{tool:'test',online:true,grant:'npm-ci-once'},{tool:'install',online:true},{tool:'build',argv:['x']},{tool:'toString'}])
    assert.throws(()=>d.command('project-run',{thread,...item}))
  for(const options of [{tool:'install',online:true,grant:'npm-ci-once'},{tool:'install'},{tool:'preview'}]){
    d.command('project-run',{thread,...options})
    await d.rt.projectJobs.active.get(thread).promise
  }
  const results=await handle(d.rt,{op:'project-tools',thread})
  assert.deepEqual(args,[['install',true],['install',false],['preview',false]])
  assert.equal(results.preview.url,url)
  assert.ok(!JSON.stringify(d.store.rows('SELECT * FROM project_runs')).includes('preview='))
  const other=d.command('open',{client:'beta',path:d.path}).thread
  assert.equal(other,thread)
  assert.throws(()=>d.command('stop-preview',{thread:randomUUID(),job:results.preview.id}))
  d.command('stop-preview',{thread,job:results.preview.id})
  assert.equal(closed,1)
  assert.equal(d.rt.projectJobs.inspect(thread).preview,undefined)
})

test('服务中断后标记手动操作，不能把中断当结束回执，也不自动恢复',async t=>{
  const d=desk(t,()=>assert.fail())
  const thread=d.project()
  const wait=barrier()
  d.rt.projectJobs.runner=async ({signal})=>wait.hold(signal)
  d.command('project-run',{thread,tool:'build'})
  await wait.reached
  await d.restartFromSnapshot()
  assert.equal(d.rt.projectJobs.inspect(thread).jobs[0].state,'interrupted')
  assert.equal(d.rt.projectJobs.active.size,0)
})

test('管家检查候选副本、收到回执、主动提交、独立 AI 审批、核验和收尾',async t=>{
  const d=desk(t,({step,data})=>{
    if(step==='manager')return create
    if(step==='decide')return submit
    if(step==='gate')return pass(data)
    if(step==='close')return finish(data)
  })
  const thread=enabled(d),file=join(d.path,'index.html')
  let candidate
  d.rt.projectJobs.runner=async ({ws,tool,online,steps})=>{
    assert.deepEqual(steps,create.browserSteps)
    assert.equal(tool,'browser')
    assert.equal(online,false)
    assert.equal(existsSync(file),false)
    candidate=ws.read('index.html')
    return {...success,metrics:[{width:1280,height:820,passed:1,errors:0,fault:0,debug:'不转交原始日志'},{width:390,height:844,passed:1,errors:0,fault:0}]}
  }
  const b=await d.send(thread,'做一个网页')
  assert.equal(candidate,'<h1>岛</h1>')
  assert.equal(b.state,'done',b.error||b.aiApproval?.reason)
  assert.deepEqual(d.calls.map(c=>c.step),['manager','decide','gate','close'])
  assert.equal(d.calls[1].data.toolResults[0].output,success.output)
  assert.deepEqual(d.calls[1].data.toolResults[0].steps,create.browserSteps)
  assert.equal(d.calls[2].data.operations[0].ok,true)
  const evidence=d.calls[2].data.operations[0]
  assert.deepEqual(evidence.steps,create.browserSteps)
  assert.deepEqual(evidence.screens.map(s=>[s.width,s.passed,s.errors,s.fault]),[[1280,1,0,0],[390,1,0,0]])
  assert.ok(!JSON.stringify(evidence).includes('不转交原始日志'))
  assert.ok(!JSON.stringify(evidence).includes('<script>'))
  assert.equal(d.calls[3].data.delivery.approval,'ai')
  assert.equal(readFileSync(file,'utf8'),candidate)
  const view=viewBatch(d.rt,b)
  assert.equal(view.roles.at(-1).inputRevision,b.proposal.revision)
  assert.equal(view.aiApproval.status,'approved')
  assert.equal(d.rt.projectJobs.inspect(thread).jobs.length,0)
  assert.equal(b.decision.method,'ai')
})

test('未开权限不能调工具，拒绝自定义命令和联网参数，管家仍可直接回答',async t=>{
  for(const tools of [['browser'],['sh'],[{tool:'install',online:true}],['test','test']]){
    const d=desk(t,({step})=>step==='manager'?{action:'work',summary:'检查',tools}:{action:'answer',answer:'无法执行'})
    const thread=tools[0]==='browser'?d.project():enabled(d)
    d.rt.projectJobs.runner=async()=>assert.fail()
    const b=await d.send(thread,'检查项目')
    assert.equal(b.state,'done',b.error)
    assert.ok(d.calls[1].data.reason)
    assert.equal(b.tools,undefined)
  }
})

for(const variant of ['failed','fixed','changed'])test('检查结果与候选版本绑定 · '+variant, async t=>{
  let n=0,calls=0
  const d=desk(t,({step,data})=>{
    if(step==='manager')return create
    if(step==='decide'){
      if(++n===1 && variant==='fixed')return {action:'work',summary:'重新检查',tools:['browser']}
      if(n===1 && variant==='changed')return {action:'work',summary:'调整标题',files:[{path:'index.html',text:'<h1>岛屿</h1>'}],submit:true}
      return submit
    }
    if(step==='gate')return pass(data)
    if(step==='close')return finish(data)
  })
  const thread=enabled(d)
  d.rt.projectJobs.runner=async ()=>({...success,ok:variant==='changed'||++calls>1})
  const b=await d.send(thread,'做一个网页')
  assert.equal(b.state,variant==='fixed'?'done':'approval',b.error||b.aiApproval?.reason)
  assert.equal(existsSync(join(d.path,'index.html')),variant==='fixed')
  if(variant!=='fixed')assert.equal(b.approver,undefined)
})

test('离线演练、清空现有文件、附件、删除等必须转人工审批',()=>{
  const t={permission:'confirm',approvalMode:'ai'}
  const b={approvalMode:'ai',notes:[],sources:[],client:'alpha',proposal:{files:[{name:'index.html',hash:'1',bytes:10}]}}
  assert.equal(manualReason(b,t),'')
  for(const changed of [{client:'local'},{attachmentProof:'a'},{proposal:{files:[{name:'index.html',before:'abc',hash:'2',bytes:0}]}},{proposal:{files:[{name:'index.html',hash:null}]}}])
    assert.ok(manualReason({...b,...changed},t))
})

test('浏览器验收仅接收按钮文字和预期，不接受网址、任意脚本或过长步骤',async t=>{
  const {toolPlan}=await import('../../src/desk/project-jobs.js')
  const run={thread:{projectTools:true},b:{}}
  const step={click:'开始',expect:'暂停'}
  for(const steps of [null,{},[{...step,url:'https://example.com'}],[{...step,script:'run'}],[{click:'',expect:'a'}],Array(7).fill(step)]){
    assert.throws(()=>toolPlan(run,['browser'],steps))
  }
  assert.throws(()=>toolPlan(run,['build'],[step]))
  assert.deepEqual(toolPlan(run,['test','browser'],[step]),['test','browser'])
})
test('管家工程任务中可以停止，未写回也不会发起审批或收尾',async t=>{
  const wait=barrier()
  const d=desk(t,()=>create)
  const thread=enabled(d)
  d.rt.projectJobs.runner=async ({signal})=>wait.hold(signal)
  const result=d.command('send',{thread,client:'alpha',text:'在副本先运行'})
  await wait.reached
  assert.equal(d.store.batch(result.batch).activeTool.tool,'browser')
  d.command('stop',result)
  const b=await d.rt.wait(result.batch)
  assert.equal(b.state,'stopped',b.error)
  assert.equal(d.calls.length,1)
  assert.equal(b.tools[0].ok,false)
  assert.equal(existsSync(join(d.path,'index.html')),false)
})
