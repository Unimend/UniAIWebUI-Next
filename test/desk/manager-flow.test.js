import test from 'node:test'
import assert from 'node:assert/strict'
import {existsSync,readFileSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {desk,barrier} from './fixtures.js'
import {timerCase} from './timer-case.js'
import {checkLabel} from '../../web/desk/ui.js'
import {viewBatch} from '../../src/desk/views.js'
import {handleOutputs} from '../../src/desk/outputs.js'
import {checkSubmission} from '../../src/executor/manager-proof.js'

const work=x=>({action:'work',summary:'管家决定',...x})
const answer={action:'answer',answer:'暂缓写入'}
const html={path:'index.html',text:'<h1>海边</h1>'}
const run=x=>work({files:[html],tools:['test'],onPass:'submit',...x})
const approve=data=>({verdict:'approve',summary:'检查通过',revision:data.revision})
const done=data=>({answer:'已写入并核验',receipt:data.delivery.receipt})
const ok={ok:true,output:'模拟通过',exitCode:0}
const job=(id,rule,kind='read')=>({id,role:id,kind,brief:'检查要求',returns:rule})
function ready(d,mode='ai'){
  const thread=d.project()
  d.command('permission',{thread,permission:'confirm',approvalMode:mode,collaborators:['beta'],projectTools:true})
  d.rt.projectJobs.runner=async ()=>ok
  return thread
}
const approval=b=>({thread:b.thread,batch:b.id,revision:b.proposal.revision})
const paths=d=>d.calls.map(c=>c.step)

test('相同专注钟、两名助手和一次独立审批，按管家指令合并取件与送审，保留核验后收尾',async t=>{
  const before=await timerCase(t,{fast:false})
  const after=await timerCase(t)
  assert.deepEqual(before.b.proposal.files.map(f=>f.hash),after.b.proposal.files.map(f=>f.hash))
  assert.ok(after.stats.inputBytes<before.stats.inputBytes)
  assert.deepEqual([before.stats.manager,after.stats.manager],[5,3])
  assert.ok(after.d.calls[0].input.includes('onPass') && after.d.calls[0].input.includes('returns'))
  const {d,b}=after
  assert.equal(viewBatch(d.rt,b).orchestration.afterPass,true)
  await d.restart()
  const output=await handleOutputs(d.store,{op:'output-text',...approval(b),name:'timer.js'})
  assert.equal(output.text,readFileSync(join(d.path,'timer.js'),'utf8'))
})

test('回传按助手独立选择，完整依据不附带原始响应、旁人文件、同名旧文件或未指定材料',async t=>{
  let seen=0
  const d=desk(t,({step,data,input})=>{
    if(step==='manager')return work({tasks:[
      job('brief',{summary:'short'}),job('full',{summary:'full'}),job('ref',{summary:'none'}),
      job('code',{summary:'none',files:['main.txt','old.txt','other.txt','large.txt','gone.txt']},'write'),
      job('other',{},'write')]})
    if(step==='read')return {summary:data.id+'结论',details:data.id+'长文',debug:'敏感原始字段'}
    if(step==='write' && data.id==='code')return {summary:'已交付',files:[
      {path:'main.txt',edits:[{from:'first',to:'second'}]},
      {path:'large.txt',text:'x'.repeat(18000)},
      {path:'private-notes.txt',text:'未点名内容'},
      {path:'gone.txt',op:'delete'}]}
    if(step==='write')return {summary:'另一人',files:[{path:'other.txt',text:'另一人正文'}]}
    if(step==='decide'){
      if(++seen>1){
        assert.deepEqual(data.receipts,[])
        assert.ok(!input.includes('second'))
        return answer
      }
      assert.doesNotMatch(input,/敏感原始字段|另一人正文|未点名内容|不该带回的旧文件|brief长文|ref结论|已交付|x{50}/)
      const items=Object.fromEntries(data.receipts.map(r=>[r.id,r]))
      assert.equal(items.brief.summary,'brief结论')
      assert.equal(items.full.details,'full长文')
      assert.equal(items.ref.summary,undefined)
      assert.ok(Number.isInteger(items.ref.record))
      const files=items.code.files
      assert.equal(files[0].text,'second version')
      assert.ok(files[1].unavailable && files[2].unavailable)
      assert.equal(files[3].bytes,18000)
      assert.ok(files[3].deferred && files[3].text===undefined)
      assert.equal(files[4].deleted,true)
      return work({check:['main.txt']})
    }
  })
  for(const [name,text] of [['main.txt','first version'],['old.txt','不该带回的旧文件'],['gone.txt','old']])
    writeFileSync(join(d.path,name),text)
  const b=await d.send(d.project(),'仅演练')
  assert.equal(b.state,'done',b.error)
  assert.equal(seen,2)
  assert.equal(b.unpublished,true)
  assert.ok(d.store.entry(b.tasks.find(j=>j.id==='ref').call).output.includes('ref长文'))
  assert.ok(d.store.entry(b.tasks.find(j=>j.id==='code').call).output.includes('未点名内容'))
  assert.equal(readFileSync(join(d.path,'main.txt'),'utf8'),'first version')
})

test('自动回传共用预算，超限保留短回执和编号，按需回查分页，返工用新回执',async t=>{
  let n=0
  const d=desk(t,({step,data})=>{
    if (step==='manager')return work({tasks:[job('A',{summary:'full'}),job('B',{summary:'full'}),job('C',{summary:'full'})]})
    if (step==='read')return {summary:'第'+data.attempt+'版',details:data.id.repeat(data.id==='C'?20000:13000)}
    if (step==='decide'){
      if(++n===1){
        assert.equal(data.receipts[0].details.length,13000)
        assert.ok(data.receipts[1].deferred && data.receipts[2].deferred)
        return {action:'inspect',result:data.receipts[2].record,offset:16500,length:20}
      }
      assert.deepEqual(data.receipts.map(r=>r.id),['B'])
      assert.equal(data.receipts[0].summary,'第2版')
      assert.equal(data.receipts[0].details.length,13000)
      return answer
    }
    if(step==='inspect'){
      assert.equal(data.result.details,'C'.repeat(20))
      return work({retry:[{id:'B',brief:'复查'}]})
    }
  })
  const b=await d.send(d.project(),'按需回查')
  assert.equal(b.state,'done',b.error)
  assert.equal(n,2)
})

test('回传或继续参数缺失、越界、歧义时先退给管家，不能派单、跑工具或提交',async t=>{
  const cases=[
    {tasks:[job('A',{files:['../a.js']},'write')]},
    {tasks:[job('A',{files:['a.js']})]},
    {tasks:[job('A',{files:['a.js','A.js']},'write')]},
    {tasks:[job('A',{summary:'raw'})]},
    {tasks:[job('A',{actor:'manager'})]},
    {onPass:'submit'},{tools:['git-status'],onPass:'submit'},
    {check:true,onPass:'submit',submit:false},{check:true,onPass:'review',review:false},
    {check:true,onPass:'publish'},{check:true,onPass:'review',submit:true},
    {check:true,onPass:'submit',review:true}
  ]
  for(const spec of cases){
    const d=desk(t,({step,data})=>step==='manager'?work({files:[html],...spec}):data.reason?answer:undefined)
    const b=await d.send(ready(d),'验证')
    assert.equal(b.state,'done',b.error)
    assert.deepEqual(paths(d),['manager','decide'])
    assert.ok(!b.author && !b.tools && !b.proposal && !b.submission && !b.tasks.length)
  }
})

test('不要求静态检查时照常核对每个文件和授权，UI 不把回读显示成程序检查',async t=>{
  const d=desk(t,({step,data})=>step==='manager'?work({files:[html],submit:true}):step==='close'?done(data):undefined)
  d.rt.Engine=class extends d.rt.Engine {
    checkSyntax(){throw Error('未请求语法检查')}
    checkBuild(){throw Error('未请求清单检查')}
  }
  const b=await d.send(d.project(),'小改动')
  assert.equal(b.state,'approval',b.error)
  assert.equal(checkLabel(b.proposal.checks),'文件版本已核对 · 未运行静态检查')
  assert.equal(b.proposal.checks[0].items[0].kind,'integrity')
  assert.equal(existsSync(join(d.path,'index.html')),false)
  writeFileSync(join(d.path,'index.html'),'他人编辑')
  assert.throws(()=>d.command('approve',approval(b)))
  assert.equal(readFileSync(join(d.path,'index.html'),'utf8'),'他人编辑')
})

test('按管家指定范围只检查一个候选和一个原文件，可直接送人工审批，重启后保留证据',async t=>{
  const checked=[]
  const d=desk(t,({step,data})=>{
    if(step==='manager')return work({files:[html,{path:'main.js',text:'alert(1)'}],check:['main.js','old.js'],onPass:'submit'})
    if(step==='close'){
      assert.equal(data.request,'指定范围')
      assert.deepEqual(data.afterPass.checked,['main.js'])
      assert.deepEqual(data.afterPass.observed,['old.js'])
      return done(data)
    }
  })
  d.rt.Engine=class extends d.rt.Engine {
    checkSyntax(_dir,name){checked.push(name);return '已检查'}
    checkBuild(){throw Error('多余的全量检查')}
  }
  writeFileSync(join(d.path,'old.js'),'// old')
  const b=await d.send(d.project(),'指定范围')
  assert.equal(b.state,'approval',b.error)
  assert.deepEqual(checked,['main.js','old.js'])
  assert.match(checkLabel(b.proposal.checks),/1 个文件通过指定检查/)
  assert.deepEqual(viewBatch(d.rt,b).orchestration.observed,['old.js'])
  assert.deepEqual(paths(d),['manager'])
  await d.restart()
  d.command('approve',approval(b))
  const end=await d.rt.wait(b.id)
  assert.equal(end.state,'done',end.error)
  assert.deepEqual(paths(d),['manager','close'])
  assert.equal(readFileSync(join(d.path,'main.js'),'utf8'),'alert(1)')
})

test('通过后可以先交给独立审查，审查意见必须回给管家，本版通过才可送审批',async t=>{
  const d=desk(t,({step,data})=>{
    if (step==='manager') return run({onPass:'review',review:{role:'复核',brief:'核对标题',client:'beta'}})
    if (step==='review'){
      assert.equal(data.checks[0].integrityOnly,true)
      return {verdict:'pass',summary:'标题匹配'}
    }
    if (step==='decide'){
      assert.equal(data.review.summary,'标题匹配')
      assert.equal(data.toolResults[0].ok,true)
      return work({submit:true})
    }
    if(step==='gate')return approve(data)
    if(step==='close')return done(data)
  })
  const b=await d.send(ready(d),'测试后独立审查')
  assert.equal(b.state,'done',b.error)
  assert.deepEqual(paths(d),['manager','review','decide','gate','close'])
  assert.equal(b.reviewer.client,'beta')
  assert.equal(b.reviewRequired,true)
  assert.ok(!b.afterPass)
})

test('默认及显式 decide 都先返回测试结果，兼容旧工具请求，默认不会替管家送审',async t=>{
  for(const fields of [{},{submit:true},{onPass:'decide'}]){
    const d=desk(t,({step,data})=>{
      if(step==='manager')return work({files:[html],tools:['test'],...fields})
      assert.equal(data.toolResults[0].ok,true)
      return answer
    })
    const b=await d.send(ready(d),'自己看结果')
    assert.equal(b.state,'done',b.error)
    assert.deepEqual(paths(d),['manager','decide'])
    assert.ok(!b.verified && !b.submission && b.unpublished)
  }
})

test('失败、缺少文件、部分通过或有未读回执时取消预设，不调用审批或写入',async t=>{
  for(const type of ['syntax','deleted','absent','tool','unseen','empty','worker-failed']){
    const d=desk(t,({step,data})=>{
      if(step==='manager'){
        if(type==='syntax')return run({check:true})
        if(type==='absent')return run({check:['missing.js']})
        if(type==='deleted')return run({check:['remove.js'],files:[{path:'remove.js',op:'delete'}]})
        if(type==='unseen' || type==='worker-failed')return run({tasks:[job('A',{})]})
        if(type==='empty')return run({files:undefined})
        return run({tools:['test','build','browser']})
      }
      if(step==='read'){
        if(type==='worker-failed')throw Error('助手失败')
        return '新发现'
      }
      if(step==='decide'){
        assert.ok(data.reason)
        if(type==='syntax')assert.equal(data.checks[0].ok,false)
        if(type==='absent'||type==='deleted')assert.equal(data.observed[0].ok,false)
        if(type==='unseen')assert.equal(data.receipts[0].summary,'新发现')
        if(type==='worker-failed')assert.equal(data.tasks[0].status,'failed')
        if(type==='tool')assert.deepEqual(data.toolResults.map(r=>r.ok),[true,false])
        return answer
      }
    })
    if(type==='deleted')writeFileSync(join(d.path,'remove.js'),'// retained')
    const thread=ready(d)
    if(type==='syntax')d.rt.Engine=class extends d.rt.Engine{
      checkSyntax(){throw Object.assign(Error('格式错误'),{invalidContent:true})}
    }
    d.rt.projectJobs.runner=async ({tool})=>tool==='build'?{ok:false,output:'error'}:ok
    const b=await d.send(thread,'不要误提交 '+type)
    assert.equal(b.state,'done',b.error)
    assert.ok(!b.verified && !b.afterPass && !b.submission)
    assert.equal(paths(d).at(-1),'decide')
    assert.equal(paths(d).includes('gate'),false)
    assert.equal(existsSync(join(d.path,'index.html')),false)
    if(type==='deleted')assert.ok(existsSync(join(d.path,'remove.js')))
  }
})

test('测试中用户补话，原测试通过也要回管家，指令只送达一次',async t=>{
  const gate=barrier()
  const d=desk(t,({step,data})=>{
    if(step==='manager')return run()
    if(step==='decide'){
      assert.deepEqual(data.notes,['暂时不要交付'])
      assert.ok(data.toolResults[0].ok)
      return answer
    }
  })
  const thread=ready(d)
  d.rt.projectJobs.runner=async ({signal})=>{await gate.hold(signal);return ok}
  const {batch}=d.command('send',{thread,text:'测试补话',client:'alpha'})
  await gate.reached
  d.command('note',{thread,batch,actor:'manager',text:'暂时不要交付'})
  gate.release()
  const b=await d.rt.wait(batch)
  assert.equal(b.state,'done',b.error)
  assert.equal(b.notes[0].status,'delivered')
  assert.deepEqual(paths(d),['manager','decide'])
  assert.ok(!b.submission && !b.verified && b.unpublished)
})

test('工具通过后仍受独立审批约束，回执或本版本通过依据被替换不能发布',async t=>{
  const d=desk(t,({step,data})=>{
    if(step==='manager')return run({tools:['test','browser'],browserSteps:[{click:'开始',expect:'暂停'}]})
    if(step==='gate')return {...approve(data),verdict:'manual'}
    if(step==='close')return done(data)
  })
  const b=await d.send(ready(d),'测试通过后送审')
  assert.equal(b.state,'approval',b.error)
  assert.deepEqual(paths(d),['manager','gate'])
  assert.ok(!b.verified && b.afterPass)
  assert.equal(existsSync(join(d.path,'index.html')),false)
  const original=d.store.batch(b.id)
  checkSubmission(d.store,original)
  for(const mutate of [x=>x.tools.pop(),x=>x.tools.reverse(),x=>x.tools[1].ok=false,
    x=>x.tools[0].call--,x=>x.tools[1].steps[0].expect='结束',x=>x.tools[1].version='stale',
    x=>x.tools[0].output='换掉证据',x=>x.afterPass.revision='new',x=>delete x.afterPass]){
    const copy=structuredClone(original)
    mutate(copy)
    assert.throws(()=>checkSubmission(d.store,copy))
  }
  d.command('approve',approval(b))
  assert.equal((await d.rt.wait(b.id)).state,'done')
  assert.equal(readFileSync(join(d.path,'index.html'),'utf8'),html.text)
})


test('工程原件变化、管家停止、检查中断都不能沿用通过后送审的决定',async t=>{
  for (const condition of ['external','stop','interrupted']){
    const gate=barrier(),file='index.html'
    const d=desk(t,()=>run())
    const thread=ready(d)
    d.rt.projectJobs.runner=async ({signal})=>{await gate.hold(signal);return ok}
    const {batch}=d.command('send',{thread,text:'变更',client:'alpha'})
    await gate.reached
    if(condition==='external')writeFileSync(join(d.path,file),'外部修改')
    if(condition==='stop')d.command('stop',{thread,batch})
    if(condition==='interrupted')await d.restartFromSnapshot()
    gate.release()
    const b=condition==='interrupted'?d.store.batch(batch):await d.rt.wait(batch)
    assert.ok(!b.afterPass && !b.verified && !b.submission)
    assert.deepEqual(paths(d),['manager'])
    if(condition==='external'){
      assert.equal(b.state,'blocked')
      assert.equal(readFileSync(join(d.path,file),'utf8'),'外部修改')
    }else assert.equal(existsSync(join(d.path,file)),false)
  }
})

test('失败后由管家修正并明确要求重测，本版通过只送审一次，收尾仍可主动维护项目记忆',async t=>{
  let n=0
  const d=desk(t,({step,data})=>{
    if(step==='manager')return run()
    if(step==='decide'){
      assert.equal(data.toolResults[0].ok,false)
      return run({files:[{path:'index.html',edits:[{from:'海边',to:'山湾'}]}]})
    }
    if(step==='gate'){
      assert.equal(data.operations.length,1)
      assert.equal(data.operations[0].ok,true)
      assert.equal(data.files[0].proposed,'<h1>山湾</h1>')
      return approve(data)
    }
    if(step==='close'){
      assert.equal(data.request,undefined)
      assert.equal(data.afterPass.operations.length,1)
      return {...done(data),memory:{action:'add',kind:'fact',topic:'页面主题',text:'已交付山湾主题'}}
    }
  })
  const thread=ready(d)
  d.rt.projectJobs.runner=async ()=>++n===1?{ok:false,output:'主题不匹配'}:ok
  const b=await d.send(thread,'页面要改成山湾')
  assert.equal(b.state,'done',b.error)
  assert.deepEqual(paths(d),['manager','decide','gate','close'])
  assert.deepEqual(b.tools.map(r=>r.ok),[false,true])
  assert.notEqual(b.tools[0].version,b.tools[1].version)
  assert.equal(b.afterPass.call,b.tools[1].call)
  assert.equal(d.store.thread(thread).memory.at(-1).text,'已交付山湾主题')
  assert.equal(d.store.entry(b.user).input,'页面要改成山湾')
})

