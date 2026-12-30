import test from 'node:test'
import assert from 'node:assert/strict'
import {existsSync,renameSync,readFileSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {randomUUID} from 'node:crypto'
import {desk,barrier} from './fixtures.js'

function normal({step,data}) {
  if (step==='manager') return {action:'plan',tasks:[{id:'dev',role:'开发',kind:'write',brief:'写入文本'}]}
  if (step==='write') return {summary:'已准备文本',files:[{path:'a.txt',text:'第'+data.attempt+'版'}]}
  if (step==='review') return {verdict:'pass',summary:'同意'}
  throw new Error('不能收尾或写入')
}

test('已受理命令遇到不可用的副本目录，明确终止且可以继续下一轮，重放原请求不重复派单',async t=>{
  const d=desk(t,normal),thread=d.project()
  const folder=join(d.store.root,'artifacts')
  writeFileSync(folder,'占位',{flag:'wx'})
  const req={key:randomUUID(),op:'send',thread,client:'alpha',text:'开发'}
  const first=d.rt.command(req)
  assert.equal((await d.rt.wait(first.batch)).state,'blocked')
  assert.ok(!d.store.active(thread))
  assert.equal(d.rt.command(req).replay,true)
  assert.equal(d.calls.length,0)
  renameSync(folder,folder+'.fixture')
  assert.equal((await d.send(thread,'重新派单')).state,'approval')
  assert.deepEqual(d.calls.map(c=>c.step),['manager','write','review'])
})

for (const issue of ['检查服务异常','审查文件缺失','审查内容不符','检查期间原件变化']) {
  test(issue+'时不发起额外模型轮次，保留原件',async t=>{
    const d=desk(t,normal),thread=d.project()
    const file=join(d.path,'a.txt')
    d.rt.Engine=class extends d.rt.Engine {
      checkSyntax() {
        if (issue==='检查服务异常') throw new Error(issue)
        return super.checkSyntax()
      }
      readRevision(dir,files) {
        const map=super.readRevision(dir,files)
        if (issue==='审查文件缺失') map.clear()
        if (issue==='审查内容不符') map.set('a.txt','错误版本')
        if (issue==='检查期间原件变化') writeFileSync(file,'用户手动写入',{flag:'wx'})
        return map
      }
    }
    const b=await d.send(thread,'开发')
    assert.equal(b.state,'blocked')
    assert.match(b.error,/检查服务异常|版本不完整|材料与版本不符|工程已有变化/)
    assert.deepEqual(d.calls.map(c=>c.step),['manager','write'])
    assert.equal(existsSync(file),issue==='检查期间原件变化')
    assert.equal(d.store.publication(b.id),undefined)
  })
}

test('真实语法问题由原作者修复，新版本再次送审',async t=>{
  const d=desk(t,normal),thread=d.project()
  let n=0
  d.rt.Engine=class extends d.rt.Engine {
    checkSyntax() {
      if (!n++) throw Object.assign(new SyntaxError('语法错误'),{invalidContent:true})
      return super.checkSyntax()
    }
  }
  const b=await d.send(thread,'开发')
  assert.equal(b.state,'approval',b.error)
  assert.deepEqual(b.reviews.map(r=>r.verdict),['return','pass'])
  const calls=d.calls.filter(c=>c.step==='write')
  assert.equal(calls[0].id,calls[1].id)
  assert.match(calls[1].data.fix,/语法错误/)
})

for (const phase of ['检查','审查读取']) {
  test(phase+'时停止审查助手，不能再派单或进入审批',async t=>{
    const wait=barrier()
    let interrupted
    const seen=[]
    const d=desk(t,req=>{
      const result=normal(req)
      if (req.step==='write') result.files.push({path:'b.txt',text:'另一个文件'})
      return result
    }),thread=d.project()
    d.rt.Engine=class extends d.rt.Engine {
      async checkSyntax(dir,name,signal) {
        seen.push(name)
        interrupted=signal
        if (phase==='检查') await wait.hold(signal)
        return super.checkSyntax()
      }
      async readRevision(dir,files,signal) {
        interrupted=signal
        if (phase==='审查读取') await wait.hold(signal)
        return super.readRevision(dir,files)
      }
    }
    const {batch}=d.command('send',{thread,text:'开发',client:'alpha'})
    await wait.reached
    d.command('stop',{thread,batch,actor:'review'})
    assert.equal(interrupted.aborted,true)
    const b=await d.rt.wait(batch)
    assert.deepEqual(seen,phase==='检查'?['a.txt']:['a.txt','b.txt'])
    assert.equal(b.state,'stopped',b.error)
    assert.deepEqual(d.calls.map(c=>c.step),['manager','write'])
    assert.equal(d.store.publication(batch),undefined)
    assert.equal(existsSync(join(d.path,'a.txt')),false)
  })
}

for (const when of ['审查期间','批准之前']) {
  test(when+'删除副本中目标重新出现，禁止提交原件',async t=>{
    const wait=barrier()
    const d=desk(t,async ({step,signal,data})=>{
      if (step==='manager') return normal({step,data})
      if (step==='write') return {summary:'删除副本',files:[{op:'delete',path:'a.txt'}]}
      assert.equal(step,'review')
      assert.equal(data.files[0].text,null)
      if (when==='审查期间') await wait.hold(signal)
      return {verdict:'pass',summary:'同意'}
    })
    const file=join(d.path,'a.txt')
    writeFileSync(file,'原内容')
    const thread=d.project()
    const {batch}=d.command('send',{thread,text:'删除 a.txt',client:'alpha'})
    if (when==='审查期间') await wait.reached
    else await d.rt.wait(batch)
    const p=d.store.batch(batch).proposal
    writeFileSync(join(d.store.root,'artifacts',batch,'review-'+p.number,'a.txt'),'外部插入',{flag:'wx'})
    if (when==='审查期间') {
      wait.release()
      const b=await d.rt.wait(batch)
      assert.equal(b.state,'blocked')
      assert.match(b.error,/待删文件/)
    } else {
      assert.throws(()=>d.command('approve',{thread,batch,revision:p.revision}),/待删文件/)
    }
    assert.equal(readFileSync(file,'utf8'),'原内容')
    assert.equal(d.store.publication(batch),undefined)
  })
}

for (const mixed of [false,true]) test('多个原作者仅收到本人的完整错误与明确复审要求 · '+(mixed?'程序与审查同时退回':'程序退回'),async t=>{
  const ids=['east','west','central','unchanged']
  const d=desk(t,({step,data})=>{
    if (step==='manager') return {action:'plan',tasks:ids.map(id=>({id,role:id,kind:'write',brief:'编写对应资料'}))}
    if (step==='write') return {summary:'完成 '+data.id,
      files:[1,2,3].map(i=>({path:data.id+'-'+i+'.txt',text:'资料版本'+data.attempt}))}
    if (step==='review' && mixed && data.attempt===1)
      return {verdict:'return',authors:['central'],summary:'中区文案还需要注明日期'}
    // Passing a review must not let stale author hints schedule new work.
    if (step==='review') return {verdict:'pass',summary:'同意',authors:['unchanged']}
    throw new Error('没有批准正式写入')
  })
  const thread=d.project()
  d.rt.Engine=class extends d.rt.Engine {
    checkSyntax(dir,name) {
      if (/^(east|west)-/.test(name) && readFileSync(join(dir,name),'utf8')==='资料版本1')
        throw Object.assign(new SyntaxError('原因'+name+'。'+'错'.repeat(420)+'结束'+name),{invalidContent:true})
      return super.checkSyntax()
    }
  }
  const b=await d.send(thread,'分区制作')
  assert.equal(b.state,'approval',b.error)
  assert.deepEqual(b.reviews.map(r=>r.verdict),['return','pass'])
  const calls=id=>d.calls.filter(c=>c.step==='write' && c.data.id===id)
  assert.equal(calls('unchanged').length,1)
  assert.equal(calls('central').length,mixed?2:1)
  if (mixed) assert.equal(calls('central')[1].data.fix,'中区文案还需要注明日期')
  for (const id of ['east','west']) {
    const seq=calls(id)
    assert.equal(seq.length,2)
    assert.equal(seq[0].id,seq[1].id)
    const {fix}=seq[1].data
    assert.ok(fix.length>1200)
    for (const i of [1,2,3]) assert.ok(fix.includes('结束'+id+'-'+i+'.txt'))
    assert.doesNotMatch(fix,/同意|中区文案|完整回执/)
    assert.ok(!fix.includes(id==='east'?'west-':'east-'))
  }
  assert.notEqual(b.reviews[0].revision,b.reviews[1].revision)
  assert.ok(!d.store.publication(b.id))
  for (const id of ids) assert.ok(!existsSync(join(d.path,id+'-1.txt')))
})

