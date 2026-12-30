import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync,readdirSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {desk} from './fixtures.js'
import {activeMemory} from '../../src/desk/project-memory.js'

for(const [input,name,content] of [
  ['写入 notes.txt 内容为 这条候选必须拒绝。','notes.txt','这条候选必须拒绝。'],
  ['新建 notes.txt 内容为 风从东岸来，船在码头停。','notes.txt','风从东岸来，船在码头停。'],
  ['请帮我向「备忘.txt」写入“第 1 行\n第 2 行”','备忘.txt','第 1 行\n第 2 行'],
  ['把记录.md的内容改为「以后统一按这个方案做。不要再写入其他文件。」','记录.md','以后统一按这个方案做。不要再写入其他文件。'],
  ['往 notes.txt 写入：网页标题为「山海」','notes.txt','网页标题为「山海」'],
  ['创建 notes.txt：文中的内容为“确认使用蓝色”','notes.txt','文中的内容为“确认使用蓝色”']
]) test('离线正文严格从路径和动作之后提取，拒绝不误写 · '+input.split('\n')[0],async t=>{
  const d=desk(t),thread=d.project('local')
  writeFileSync(join(d.path,name),'原始内容\n')
  const b=await d.send(thread,input,'local')
  assert.equal(b.state,'approval',b.error)
  assert.deepEqual(b.tasks,[])
  assert.equal(b.reviewer,null)
  assert.equal(b.proposal.files[0].actor,'manager')
  assert.deepEqual(JSON.parse(d.store.entry(b.managerCall).output).files,[{path:name,text:content+'\n'}])
  assert.equal(readFileSync(join(d.path,name),'utf8'),'原始内容\n')
  d.command('reject',{thread,batch:b.id,revision:b.proposal.revision})
  assert.equal(d.store.batch(b.id).state,'rejected')
  assert.deepEqual(activeMemory(d.store.thread(thread)),[])
  assert.equal(readFileSync(join(d.path,name),'utf8'),'原始内容\n')
  assert.deepEqual(readdirSync(d.path),[name])
})

test('离线未提供文件正文时不发起助手任务，明确指定正文后仅交付字面内容',async t=>{
  const d=desk(t),thread=d.project('local')
  for (const input of ['写入 notes.txt','新建 notes.txt 内容为「」']) {
    const a=await d.send(thread,input,'local')
    assert.equal(a.state,'done',a.error)
    assert.equal(a.tasks.length,0)
    assert.match(d.store.entry(a.answer).output,/请指定文本内容/)
  }
  assert.deepEqual(readdirSync(d.path),[])
  const sentence='以后统一按这个方案做。'
  const b=await d.send(thread,'写入 notes.txt 内容为 '+sentence,'local')
  assert.equal(b.state,'approval',b.error)
  d.command('approve',{thread,batch:b.id,revision:b.proposal.revision})
  const done=await d.rt.wait(b.id)
  assert.equal(done.state,'done',done.error)
  assert.equal(readFileSync(join(d.path,'notes.txt'),'utf8'),sentence+'\n')
  const facts=activeMemory(d.store.thread(thread))
  assert.ok(facts.every(m=>m.kind==='fact'&&!m.text.includes(sentence)))
  const read=await d.send(thread,'读取notes.txt','local')
  assert.equal(read.state,'done',read.error)
  assert.equal(JSON.parse(d.store.entry(read.tasks[0].call).output).details,sentence+'\n')
})
