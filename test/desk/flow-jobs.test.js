import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { handle, viewBatch } from '../../src/desk/views.js'
import { desk, barrier } from './fixtures.js'

test('独立任务并行，按依赖取副本，退回仅重跑原作者及下游，复审后跨重启提交', async t => {
  const copy = barrier()
  const style = barrier()
  const checked = barrier()
  const d = desk(t, async ({step,data,signal}) => {
    if (step === 'manager') return {
      action:'plan', tasks:[
        { id:'audit', role:'内容核对', brief:'核对文案', kind:'read', paths:['page.txt'], depends:['copy'] },
        { id:'copy', role:'文案', brief:'撰写首页', kind:'write', paths:['page.txt'] },
        { id:'style', role:'配色', brief:'提供色值', kind:'write', paths:['color.txt'], client:'beta' }
      ], review:{ role:'校对', client:'beta' }
    }
    if (step === 'write' && data.id === 'style') {
      await style.hold(signal)
      return {summary:'配色完成', files:[{path:'color.txt',text:'蓝'}]}
    }
    if (step === 'write') {
      if (data.attempt === 1) await copy.hold(signal)
      return { summary:'文案第' + data.attempt + '版', files:[{
        path:'page.txt', edits:[data.attempt === 1 ? {from:'原文',to:'草稿'} : {from:'草稿',to:'定稿'}]
      }] }
    }
    if (step === 'read') {
      if (data.attempt === 1) await checked.hold(signal)
      return {summary:'核对了' + data.files[0].text}
    }
    if (step === 'review') return data.attempt === 1 ?
      { verdict:'return', summary:'请把草稿改成定稿', authors:['copy'] } :
      { verdict:'pass', summary:'已复核定稿' }
    if (step === 'close') return {receipt:data.delivery.receipt,answer:'已核验',memory:'文案和配色完成'}
  })
  const page = join(d.path,'page.txt')
  const color = join(d.path,'color.txt')
  writeFileSync(page,'保留行\n原文\n')
  const thread = d.project()
  d.command('permission',{thread, permission:'confirm', collaborators:['beta']})
  const {batch} = d.command('send',{thread,client:'alpha',text:'撰写文案并配色'})
  await Promise.all([copy.reached,style.reached])
  assert.deepEqual(d.calls.map(c => c.step),['manager','write','write'])
  copy.release()
  await checked.reached
  assert.deepEqual(d.calls.at(-1).data.upstream.map(u => u.summary),['文案第1版'])
  assert.equal(d.store.batch(batch).tasks.find(j => j.id === 'style').status,'running')
  assert.ok(!d.calls.some(c => c.step === 'review'))
  style.release()
  checked.release()
  const b = await d.rt.wait(batch)
  assert.equal(b.state,'approval',b.error)
  assert.equal(readFileSync(page,'utf8'),'保留行\n原文\n')
  assert.equal(existsSync(color),false)
  const role = id => d.calls.filter(c => c.data.id === id)
  const authors = role('copy')
  const reviews = role('review')
  assert.equal(role('style').length,1)
  assert.equal(authors.length,2)
  assert.equal(authors[0].id,authors[1].id)
  assert.equal(authors[1].data.fix,'请把草稿改成定稿')
  assert.equal(authors[1].data.files[0].text,'保留行\n草稿\n')
  assert.deepEqual(role('audit').map(c => c.data.files[0].text),['保留行\n草稿\n','保留行\n定稿\n'])
  assert.deepEqual(b.reviews.map(r => r.verdict),['return','pass'])
  assert.equal(reviews[0].id,reviews[1].id)
  assert.equal(reviews[0].client,'beta')
  assert.notEqual(reviews[0].data.revision,reviews[1].data.revision)
  assert.equal(new Set(d.calls.map(c => c.id)).size,5)
  assert.deepEqual(reviews.map(c => c.data.files.find(f => f.author === 'copy').text),
    ['保留行\n草稿\n','保留行\n定稿\n'])
  const view = viewBatch(d.rt,b)
  assert.equal(view.roles.find(r => r.id === 'copy').tokens,34)
  assert.equal(view.roles.find(r => r.id === 'review').tokens,null)
  assert.equal(view.metrics.tokens,null)
  assert.ok(view.roles.every(r => Number.isFinite(r.ms)))
  await d.restart()
  assert.equal(d.store.batch(batch).state,'approval')
  const revision = b.proposal.revision
  assert.equal(revision,reviews[1].data.revision)
  assert.throws(() => d.command('approve',{thread,batch,revision:reviews[0].data.revision}))
  assert.equal(readFileSync(page,'utf8'),'保留行\n原文\n')
  const changes = await handle(d.rt,{op:'changes',thread,batch,revision})
  assert.equal(changes.find(c => c.name === 'page.txt').text,'保留行\n定稿\n')
  d.command('approve',{thread,batch,revision})
  const done = await d.rt.wait(batch)
  assert.equal(done.state,'done',done.error)
  assert.equal(done.verified.revision,revision)
  assert.equal(readFileSync(page,'utf8'),'保留行\n定稿\n')
  assert.equal(readFileSync(color,'utf8'),'蓝')
  assert.equal(d.calls.at(-1).id,d.calls[0].id)
  assert.equal(d.calls.at(-1).data.verified.revision,revision)
  assert.equal(d.store.thread(thread).memory[0].revision,revision)
})

test('内置离线管家初审直通，二次改名沿用上次结果，拒绝及取消不改变文件或记忆', async t => {
  const d = desk(t)
  const thread = d.project('local')
  const path = join(d.path,'index.html')
  const submit = async (text,op) => {
    const b = await d.send(thread,text,'local')
    assert.equal(b.state,'approval',b.error)
    assert.deepEqual(b.reviews.map(r => r.verdict),['pass'])
    d.command(op,{thread,batch:b.id,revision:b.proposal.revision})
    return d.rt.wait(b.id)
  }
  const first = await submit('创建名为「远山」的网页','approve')
  assert.equal(first.state,'done',first.error)
  const original = readFileSync(path,'utf8')
  assert.match(original,/<h1>远山<\/h1>/)
  await d.restart()
  const second = await submit('把标题改成「晨雾」，请独立审查','approve')
  assert.equal(second.state,'done',second.error)
  assert.equal(first.manager,second.manager)
  const edited = readFileSync(path,'utf8')
  assert.equal(edited,original.replaceAll('远山','晨雾'))
  assert.equal((await submit('把标题改成「不提交」，请独立审查','reject')).state,'rejected')
  assert.equal((await submit('把标题改成「撤销」，请独立审查','stop')).state,'stopped')
  assert.equal(readFileSync(path,'utf8'),edited)
  assert.deepEqual(d.store.thread(thread).memory.map(m => m.batch),[first.id,second.id])
})

test('只读权限、未授权客户端、依赖成环均在派单前拒绝', async t => {
  const task = {id:'check',role:'检查',kind:'read',brief:'读取文件'}
  const d = desk(t, ({data}) => ({
    action:'plan', tasks:{
      write:[{...task,kind:'write'}],
      client:[{...task,client:'beta'}],
      cycle:[{...task,depends:['other']},{...task,id:'other',depends:['check']}]
    }[data.request]
  }))
  const thread = d.project()
  d.command('permission',{thread,permission:'read',collaborators:[]})
  for (const request of ['write','client','cycle']) {
    const b = await d.send(thread,request)
    assert.equal(b.state,'blocked')
    assert.equal(b.proposal,undefined)
  }
  assert.deepEqual(d.calls.map(c => c.step),['manager','manager','manager'])
})

test('缺少本地执行器时仍可对话，有写入意图的计划在调用开发与审查之前停止',async t=>{
  const {executorStatus}=await import('../../src/executor/codex.js')
  const missing=executorStatus('unsupported-test-platform')
  assert.equal(missing.available,false)
  assert.ok(missing.detail)
  const d=desk(t,({data})=>data.request==='问候'?'你好':{
    action:'plan',tasks:[{id:'A',role:'开发',brief:'拟定文案',kind:'write',paths:['text.md']}]
  })
  d.rt.Engine=class {constructor(){throw new Error(missing.detail)}}
  const thread=d.project()
  const first=await d.send(thread,'问候')
  assert.equal(first.state,'done')
  const next=await d.send(thread,'写入文件')
  assert.equal(next.state,'blocked')
  assert.equal(next.error,missing.detail)
  assert.deepEqual(d.calls.map(c=>c.step),['manager','manager'])
  assert.equal(existsSync(join(d.path,'text.md')),false)
})
