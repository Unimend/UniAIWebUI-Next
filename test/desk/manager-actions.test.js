import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync,readFileSync,writeFileSync,statSync } from 'node:fs'
import { join } from 'node:path'
import { desk,barrier } from './fixtures.js'
import { viewBatch } from '../../src/desk/views.js'
import { handleOutputs } from '../../src/desk/outputs.js'
import { transcript } from '../../src/desk/transcript.js'

const work=fields=>({action:'work',summary:'调整网页',...fields})
const page=text=>({path:'index.html',text:'<h1>'+text+'</h1>'})
const job=(id,kind='read',depends=[])=>({id,role:'角色'+id,kind,depends,brief:'核对标题'})
const close=data=>({receipt:data.delivery.receipt,answer:'已写入并核验'})
const approval=b=>({thread:b.thread,batch:b.id,revision:b.proposal.revision})
const file=(d,name='index.html')=>join(d.path,name)
const read=(d,name)=>readFileSync(file(d,name),'utf8')
const output=(d,b,name='index.html')=>handleOutputs(d.store,{op:'output-text',...approval(b),name})
const waiting=b=>assert.equal(b.state,'approval',b.error)
async function publish(d,b) {
  waiting(b)
  d.command('approve',approval(b))
  const result=await d.rt.wait(b.id)
  assert.equal(result.state,'done',result.error)
  return result
}

test('管家自改标题，零助手，候选在审批前隔离，重启和重复批准不会重复写入，原文可查',async t=>{
  const d=desk(t,({step,data})=>{
    if (step==='manager') return {action:'inspect',files:['index.html']}
    if (step==='inspect') return work({files:[{path:'index.html',edits:[{from:'旧',to:'晨光'}]}],submit:true})
    if (step==='close') return close(data)
  })
  writeFileSync(file(d),page('旧').text)
  const thread=d.project()
  const b=await d.send(thread,'把标题改为晨光')
  waiting(b)
  assert.equal(read(d),page('旧').text)
  assert.equal(b.author.id,'manager')
  assert.equal(b.author.session,b.session)
  assert.equal(b.proposal.files[0].actor,'manager')
  assert.equal(b.tasks.length,0)
  assert.equal(b.reviewer,null)
  assert.ok(b.proposal.checks[0].ok)
  assert.equal(viewBatch(d.rt,b).roles.length,1)
  assert.deepEqual(d.calls.map(c=>c.step),['manager','inspect'])
  await d.restart()
  const cmd={op:'approve',...approval(b),key:randomUUID()}
  d.rt.command(cmd)
  const done=await d.rt.wait(b.id)
  assert.equal(done.state,'done',done.error)
  const identity=statSync(file(d)).ino
  assert.equal(d.rt.command(cmd).replay,true)
  assert.equal(statSync(file(d)).ino,identity)
  assert.equal(read(d),page('晨光').text)
  assert.equal(new Set(d.calls.map(c=>c.id)).size,1)
  assert.equal(transcript(d.store,d.store.thread(thread)).rows.at(-1).answer,'已写入并核验')
  assert.ok(await output(d,done))
  assert.equal(viewBatch(d.rt,done).metrics.tokens,51)
})

test('程序检查失败回到同一个管家，读到自己副本的现状，修正并保留之前未动的文件',async t=>{
  const d=desk(t,({step,data})=>{
    if (step==='manager') return work({files:[{path:'index.html',text:'<link rel="stylesheet" href="gone.css">'},{path:'gone.css',op:'delete'},{path:'ok.txt',text:'保留'}],check:true,submit:true})
    if (step==='decide') {
      assert.ok(data.checks.some(c=>!c.ok))
      return {action:'inspect',files:['index.html']}
    }
    if (step==='inspect') {
      assert.match(data.files[0].text,/gone.css/)
      return work({files:[page('修正')],check:true,submit:true})
    }
    if (step==='close') return close(data)
  })
  writeFileSync(file(d,'gone.css'),'/* unrelated */')
  const b=await d.send(d.project(),'删除旧样式表并修正页面')
  waiting(b)
  assert.equal(b.proposal.number,2)
  assert.ok(b.proposal.checks.every(c=>c.ok))
  assert.equal(b.reviews.length,0)
  const done=await publish(d,b)
  assert.equal(read(d),page('修正').text)
  assert.equal(read(d,'ok.txt'),'保留')
  assert.equal(existsSync(file(d,'gone.css')),false)
  assert.ok(await output(d,done))
})

test('管家与助手并行，先停一项再自行接手，增派依赖助手并按原始回执复核',async t=>{
  const held=barrier()
  let turn=0,lookup
  const d=desk(t,async ({step,data,signal})=>{
    if (step==='manager') return work({tasks:[job('long'),job('check')],wait:'none'})
    if (step==='read' && data.id==='long') return held.hold(signal)
    if (step==='read' && data.id==='check') return {summary:'建议改色',details:'保留原始资料'}
    if (step==='read' && data.id==='second') {
      assert.equal(data.upstream[0].summary,'建议改色')
      return {summary:'核对成功'}
    }
    if (step==='decide') {
      if (++turn===1) {
        await held.reached
        return work({files:[page('管家')],wait:'none'})
      }
      if (turn===2) {
        assert.deepEqual(data.own,['index.html'])
        return work({stop:['long'],tasks:[job('second','read',['check'])]})
      }
      lookup=data.tasks.find(t=>t.id==='check').record
      return {action:'inspect',result:lookup}
    }
    if (step==='inspect') {
      assert.equal(data.result.details,'保留原始资料')
      return work({submit:true})
    }
    if (step==='close') return close(data)
  })
  const b=await d.send(d.project(),'分析并修改')
  waiting(b)
  assert.equal(b.retiredTasks[0].status,'stopped')
  assert.equal(b.partialStop,undefined)
  assert.equal(b.tasks.length,2)
  const done=await publish(d,b)
  assert.equal(read(d),page('管家').text)
  const view=viewBatch(d.rt,done)
  assert.equal(view.roles.find(j=>j.id==='long').retired,true)
  assert.equal(view.roles.length,4)
})

test('非必要助手失败后重新分工，原作者返工、依赖复核、独立复审均由管家决定',async t=>{
  let turn=0
  const d=desk(t,({step,data})=>{
    if (step==='manager') return work({files:[page('首页')],tasks:[job('bad','write'),job('audit','read',['bad'])]})
    if (step==='write' && data.id==='bad') throw new Error('模拟客户端不可用')
    if (step==='write') return {summary:'样式提交',files:[{path:'main.css',text:data.attempt===2?'body{color:navy}':'body{color:red}'}]}
    if (step==='read') return {summary:'已查样式'}
    if (step==='decide') {
      if (++turn===1) {
        assert.match(data.tasks[0].error,/客户端不可用/)
        assert.equal(data.tasks[1].status,'blocked')
        return work({discard:['bad','audit'],tasks:[job('style','write'),job('look','read',['style'])]})
      }
      if (turn===2) return work({review:true})
      if (turn===3) {
        assert.equal(data.review.verdict,'return')
        return work({retry:[{id:'style',brief:'换成深蓝色'}]})
      }
      if (turn===4) {
        assert.equal(data.tasks[1].attempt,2)
        return work({review:true})
      }
      assert.equal(data.review.verdict,'pass')
      return work({submit:true})
    }
    if (step==='review') {
      assert.equal(data.files.find(f=>f.path==='index.html').author,'manager')
      return data.attempt===1?{verdict:'return',authors:['style'],summary:'颜色需要调整'}:{verdict:'pass',summary:'满足要求'}
    }
    if (step==='close') return close(data)
  })
  const b=await d.send(d.project(),'创建网页并检查颜色')
  waiting(b)
  assert.deepEqual(b.reviews.map(r=>r.verdict),['return','pass'])
  assert.notEqual(b.reviews[0].revision,b.proposal.revision)
  assert.equal(b.reviews[1].revision,b.proposal.revision)
  assert.equal(b.reviewer.input,b.proposal.revision)
  const authors=d.calls.filter(c=>c.step==='write' && c.data.id==='style')
  assert.equal(authors.length,2)
  assert.equal(authors[0].id,authors[1].id)
  assert.match(authors[1].data.fix,/深蓝色/)
  await publish(d,b)
  assert.equal(read(d,'main.css'),'body{color:navy}')
})

test('保留原文但舍弃旧文件，冲突时不得互相覆盖，管家明确接管后才可改同名文件',async t=>{
  let n=0
  const d=desk(t,({step,data})=>{
    if (step==='manager') return work({tasks:[job('helper','write')]})
    if (step==='write') return {summary:'助手的第一版',files:[page('助手'),{path:'out.txt',text:'不能发布'}]}
    if (step==='decide') {
      if (++n===1) return work({files:[page('覆盖')],submit:true})
      assert.match(data.reason,/同一文件/)
      return work({discard:['helper'],files:[page('亲自修正')],submit:true})
    }
    if (step==='close') {
      assert.deepEqual(data.receipts,[])
      return close(data)
    }
  })
  const b=await d.send(d.project(),'需要时接管')
  const done=await publish(d,b)
  assert.equal(read(d),page('亲自修正').text)
  assert.equal(existsSync(file(d,'out.txt')),false)
  assert.equal(done.author.attempt,2)
  assert.match(d.store.entry(done.retiredTasks[0].call).output,/助手的第一版/)
  assert.equal(transcript(d.store,d.store.thread(b.thread)).rows.length,1)
})

test('手动拒绝、改动原文件、用户停止都不能从管家自主通道提交',async t=>{
  const d=desk(t,()=>work({files:[page('新')],submit:true}))
  const thread=d.project()
  for (const op of ['reject','stop','conflict']) {
    writeFileSync(file(d),'原始')
    const b=await d.send(thread,op)
    waiting(b)
    if (op==='conflict') writeFileSync(file(d),'并行编辑')
    else d.command(op,approval(b))
    assert.throws(()=>d.command('approve',approval(b)))
    assert.equal(read(d),op==='conflict'?'并行编辑':'原始')
    assert.equal(d.store.publication(b.id),undefined)
  }
})

test('管家只读分析可主动检查来源，写入意图被拒后仍能结束且不虚构成功',async t=>{
  let turn=0
  const d=desk(t,({step,data})=>{
    if (step==='manager') return work({files:[page('不能写')],submit:true})
    if (step==='decide' && ++turn===1) {
      assert.match(data.reason,/只允许读取/)
      return work({check:['index.html']})
    }
    assert.equal(data.observed[0].ok,true)
    return {action:'answer',answer:'已查看，项目只读，没有写入。'}
  })
  writeFileSync(file(d),'旧')
  const thread=d.project()
  d.command('permission',{thread,permission:'read',collaborators:[]})
  const b=await d.send(thread,'先检查')
  assert.equal(b.state,'done',b.error)
  assert.equal(read(d),'旧')
  assert.equal(b.proposal,undefined)
  assert.equal(b.verified,undefined)
})

test('助手工作期间用户补话只送给下一次管家决定，不允许跳过用户新要求',async t=>{
  const gate=barrier()
  const d=desk(t,async({step,data,signal})=>{
    if (step==='manager') return work({tasks:[job('read')],files:[page('最早')],submit:true})
    if (step==='read') {
      await gate.hold(signal)
      return '已核对'
    }
    if (step==='decide') {
      assert.deepEqual(data.notes,['改成星空'])
      return work({files:[page('星空')],submit:true})
    }
    if (step==='close') return close(data)
  })
  const thread=d.project()
  const {batch}=d.command('send',{thread,client:'alpha',text:'做网页'})
  await gate.reached
  assert.equal(d.command('note',{batch,thread,actor:'manager',text:'改成星空'}).status,'queued')
  gate.release()
  const b=await d.rt.wait(batch)
  const done=await publish(d,b)
  assert.equal(done.notes[0].status,'delivered')
  assert.equal(read(d),page('星空').text)
  assert.equal(d.calls.filter(c=>c.data.notes).length,1)
})

test('用户停止运行中的助手优先，不能由管家舍弃后继续提交',async t=>{
  const gate=barrier()
  const d=desk(t,async({step,signal})=>{
    if (step==='manager') return work({files:[page('初版')],tasks:[job('check')]})
    if (step==='read') await gate.hold(signal)
    return work({discard:['check'],submit:true})
  })
  const thread=d.project()
  const {batch}=d.command('send',{thread,client:'alpha',text:'写入'})
  await gate.reached
  d.command('stop',{thread,batch,actor:'check'})
  const b=await d.rt.wait(batch)
  assert.equal(b.state,'stopped',b.error)
  assert.equal(existsSync(file(d)),false)
  assert.equal(d.calls.length,2)
})

test('管家可依据失败说明部分完成，草稿原文保留，正式变更与可下载产出为空',async t=>{
  const d=desk(t,({step})=>{
    if (step==='manager') return work({files:[page('草稿')],tasks:[job('bad')]})
    if (step==='read') throw new Error('无法确认')
    return {action:'answer',answer:'仅准备了草稿，尚未写入，等待核对。'}
  })
  const b=await d.send(d.project(),'先试一版')
  assert.equal(b.state,'done',b.error)
  assert.equal(b.unpublished,true)
  assert.equal(b.tasks[0].status,'failed')
  assert.equal(b.proposal,undefined)
  assert.equal(b.verified,undefined)
  assert.equal(existsSync(file(d)),false)
  assert.equal(viewBatch(d.rt,b).orchestration.unpublished,true)
  assert.equal(transcript(d.store,d.store.thread(b.thread)).rows.length,1)
})

test('独立审查后重改不能使用旧审查，必须对新版本重新核对',async t=>{
  let n=0
  const d=desk(t,({step,data})=>{
    if (step==='manager') return work({files:[page('A')],review:true})
    if (step==='review') return {summary:'检查通过',verdict:'pass'}
    if (step==='decide') {
      if (++n===1) return work({files:[page('B')],submit:true})
      if (n===2) {
        assert.match(data.reason,/尚未通过本版/)
        return work({review:true})
      }
      return work({submit:true})
    }
    if (step==='close') return close(data)
  })
  const b=await d.send(d.project(),'独立审查')
  waiting(b)
  assert.notEqual(b.reviews[0].revision,b.reviews[1].revision)
  assert.equal(b.reviews[1].revision,b.proposal.revision)
  assert.equal(b.tasks.length,0)
  assert.equal(viewBatch(d.rt,b).roles.length,2)
  await publish(d,b)
  assert.equal(read(d),page('B').text)
})

test('候选数据变形、审查被移除或提交凭证被替换均拒绝写回',async t=>{
  const d=desk(t,({step})=>{
    if (step==='manager') return work({files:[page('A')],review:true})
    if (step==='review') return {summary:'检查通过',verdict:'pass'}
    return work({submit:true})
  })
  const b=await d.send(d.project(),'审核我的版本')
  waiting(b)
  for (const change of [
    altered=>{altered.submission=b.managerCall},
    altered=>{altered.reviewer=null;altered.reviewRequired=false;altered.reviews=[]},
    altered=>{altered.author.session='wrong'},
    altered=>{altered.author.outputs[0].hash='forged'},
    altered=>{delete altered.strategy},
  ]) {
    const copy=structuredClone(b)
    change(copy)
    d.store.save(copy,'test-fixture')
    assert.throws(()=>d.command('approve',approval(b)))
    assert.equal(existsSync(file(d)),false)
  }
  d.store.save(b,'restore-fixture')
  const raw=d.store.entry(b.managerCall)
  d.store.change(raw.id,raw.output+' ',raw.meta)
  assert.throws(()=>d.command('approve',approval(b)),/管家/)
  assert.equal(existsSync(file(d)),false)
})


test('仅按 paths 共享管家候选，候选变化后旧回执不能推动提交，返工读取新版本',async t=>{
  let n=0
  const d=desk(t,({step,data,input})=>{
    if (step==='manager') return work({files:[page('版本一'),{path:'else.txt',text:'未选中的候选资料'}],
      tasks:[{...job('auditor'),paths:['index.html']}]})
    if (step==='read') {
      assert.doesNotMatch(input,/不需要传递的请求|未选中的候选资料/)
      assert.equal(data.files[0].text,page(data.attempt===1?'版本一':'版本二').text)
      return {summary:'核对完成'}
    }
    if (step==='decide') {
      if (++n===1) return work({files:[page('版本二')],submit:true})
      if (n===2) {
        assert.equal(data.tasks[0].status,'stale')
        return work({retry:[{id:'auditor',brief:'复核新版'}]})
      }
      return work({submit:true})
    }
    if (step==='close') return close(data)
  })
  const b=await d.send(d.project(),'不需要传递的请求')
  waiting(b)
  assert.equal(d.calls.filter(c=>c.step==='read').length,2)
  await publish(d,b)
  assert.equal(read(d),page('版本二').text)
})

test('不同订阅的助手只接收任务和短回执，原管家主动读取完整资料，收尾不重复发送大段内容',async t=>{
  let count=0
  const summary='A'.repeat(2500)+'精确数字3485'+'B'.repeat(2000)
  const d=desk(t,({step,data,input,client})=>{
    if (step==='manager') return work({tasks:[{...job('foreign'),client:'beta'}]})
    if (step==='read') {
      assert.equal(client,'beta')
      assert.doesNotMatch(input,/不在任务单里的详细情况/)
      return {summary}
    }
    if (step==='decide') {
      if (++count===1) {
        assert.doesNotMatch(input,/精确数字3485/)
        return {action:'inspect',result:data.receipts[0].record}
      }
      throw new Error('不应再发起新决定')
    }
    if (step==='inspect') {
      assert.equal(data.result.summary,summary)
      return work({files:[page('已核实')],submit:true})
    }
    if (step==='close') {
      assert.doesNotMatch(input,/精确数字3485/)
      assert.equal(data.receipts[0].summary,undefined)
      assert.equal(data.receipts[0].record,d.calls.find(c=>c.step==='inspect').data.result.id)
      return close(data)
    }
  })
  const thread=d.project()
  d.command('permission',{thread,permission:'confirm',collaborators:['beta']})
  const b=await d.send(thread,'不在任务单里的详细情况')
  await publish(d,b)
  assert.equal(viewBatch(d.rt,b).metrics.tokens,null)
})

test('动态分支也受并发限制，停止后不会再次调度未开始的任务',async t=>{
  let active=0,max=0
  const reach=Promise.withResolvers(), gate=barrier()
  const d=desk(t,async({step,signal})=>{
    if (step==='manager') return work({tasks:Array.from({length:8},(_,i)=>job('r'+i))})
    if (step==='read') {
      max=Math.max(max,++active)
      if (active===4) reach.resolve()
      try { await gate.hold(signal) } finally { active-- }
      return '完成'
    }
  })
  const thread=d.project()
  const {batch}=d.command('send',{thread,client:'alpha',text:'并行分析'})
  await reach.promise
  d.command('stop',{thread,batch})
  const b=await d.rt.wait(batch)
  assert.equal(max,4)
  assert.equal(active,0)
  assert.equal(d.calls.length,5)
  assert.equal(b.state,'stopped')
})

test('运行中断保留已创建的副本，重启不重派助手也不写入',async t=>{
  const gate=barrier()
  const d=desk(t,async({step,signal})=>{
    if (step==='manager') return work({files:[page('未确认')],tasks:[job('audit')]})
    if (step==='read') await gate.hold(signal)
  })
  const thread=d.project()
  const {batch}=d.command('send',{thread,client:'alpha',text:'网页'})
  await gate.reached
  await d.restartFromSnapshot()
  const b=d.store.batch(batch)
  assert.equal(b.state,'interrupted')
  assert.equal(d.calls.length,2)
  assert.equal(existsSync(file(d)),false)
  assert.equal(d.store.publication(batch),undefined)
  assert.equal(b.author.outputs.length,1)
})


test('漏记长期记忆后切到另一客户端，交接保留最近问答，决策中可回查原文，助手不继承历史',async t=>{
  let oldUser,extra=0
  const d=desk(t,({step,client,data,input})=>{
    if (step==='manager' && client==='alpha') return work({files:[page('晨星')],submit:true})
    if (step==='close' && client==='alpha') return {answer:'晨星已核验，按要求保留副标题。',receipt:data.delivery.receipt}
    if (step==='manager') {
      assert.match(data.handoff.text,/标题设为晨星/)
      assert.match(data.handoff.text,/晨星已核验/)
      return work({tasks:[job('independent')]})
    }
    if (step==='read') {
      assert.doesNotMatch(input,/晨星|副标题/)
      return '已查工程目录'
    }
    if (step==='decide') return {action:'inspect',record:oldUser}
    if (step==='inspect') {
      assert.match(data.record.text,/标题设为晨星/)
      extra++
      return {action:'answer',answer:'查到第一次的要求了。'}
    }
  })
  const thread=d.project()
  const first=await publish(d,await d.send(thread,'标题设为晨星，保留副标题'))
  oldUser=first.user
  assert.equal(d.store.thread(thread).memory.length,0)
  await d.restart()
  const next=await d.send(thread,'上次让我做什么？','beta')
  assert.equal(next.state,'done',next.error)
  assert.equal(extra,1)
  assert.equal(first.manager,next.manager)
  assert.notEqual(first.session,next.session)
  assert.equal(transcript(d.store,d.store.thread(thread)).rows.length,2)
})

test('计划超过资源上限或形成循环时，未派单前先反馈管家，由它改为亲自开发',async t=>{
  let round=0
  const d=desk(t,({step,data})=>{
    if (step==='manager') return work({tasks:Array.from({length:25},(_,i)=>job('t'+i))})
    if (step==='decide' && ++round===1) {
      assert.match(data.reason,/24/)
      return work({tasks:[job('A','read',['B']),job('B','read',['A'])]})
    }
    if (step==='decide') {
      assert.match(data.reason,/循环/)
      return work({files:[page('接手')],submit:true})
    }
    if (step==='close') return close(data)
  })
  const b=await d.send(d.project(),'按需分工')
  waiting(b)
  assert.deepEqual(b.tasks,[])
  await publish(d,b)
  assert.equal(read(d),page('接手').text)
})

test('等待首个完成的助手，按需补充新工作，不必等待另一分支',async t=>{
  const slow=barrier()
  let n=0
  const d=desk(t,async({step,data,signal})=>{
    if (step==='manager') return work({tasks:[job('slow'),job('quick')],wait:'next'})
    if (step==='read' && data.id==='slow') {
      await slow.hold(signal)
      return '慢分支完成'
    }
    if (step==='read' && data.id==='quick') return '快分支完成'
    if (step==='read' && data.id==='new') {
      slow.release()
      return '新分支完成'
    }
    if (step==='decide' && ++n===1) {
      assert.equal(data.tasks[0].status,'running')
      assert.deepEqual(data.receipts.map(r=>r.id),['quick'])
      return work({tasks:[job('new','read',['quick'])]})
    }
    if (step==='decide') {
      assert.deepEqual(data.receipts.map(r=>r.id).sort(),['new','slow'])
      return '分析完成'
    }
  })
  const b=await d.send(d.project(),'分析')
  assert.equal(b.state,'done',b.error)
  assert.equal(b.tasks.length,3)
  assert.equal(b.proposal,undefined)
})

