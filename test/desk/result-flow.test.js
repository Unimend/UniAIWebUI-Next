import test from 'node:test'
import assert from 'node:assert/strict'
import { desk } from './fixtures.js'

const large='起点'+'甲'.repeat(20480)+'🌊中间的关键事实'+'乙'.repeat(16990)+'终点'
const plan={action:'plan',tasks:[
  {id:'A',role:'核对',brief:'提取原文',kind:'read'},
  {id:'B',role:'复核',brief:'验证中间记录',kind:'read',depends:['A']}
]}

test('超长回执按需取中间两段，直接依赖和收尾只得到本批已确认内容',async t=>{
  let source
  const d=desk(t,({step,data})=>{
    if (step==='manager') return plan
    if (step==='read' && data.id==='A') return {summary:large,details:'合成依据',secret:'不能被传递'}
    if (step==='read') {
      source=data.upstream[0].record
      return {action:'inspect',result:source,offset:20482,length:8}
    }
    if (step==='close') return {action:'inspect',result:source,offset:Array.from(large).length}
    if (step==='inspect' && data.result?.details) return {answer:'复核完成',memory:''}
    if (step==='inspect') return {summary:'上游原文中段已确认'}
  })
  const thread=d.project()
  const b=await d.send(thread,'请核对原文')
  assert.equal(b.state,'done',b.error)
  assert.equal(d.calls.filter(c=>c.step==='read').length,2)
  const [first,last]=d.calls.filter(c=>c.step==='inspect').map(c=>c.data)
  assert.deepEqual(Object.keys(first),['result'])
  assert.equal(first.result.summary,'🌊中间的关键事实')
  assert.equal(first.result.next,20490)
  assert.equal(last.result.details,'合成依据')
  assert.equal(last.result.summary,'')
  assert.equal(last.result.next,undefined)
  assert.equal(last.result.secret,undefined)
  assert.ok(!d.calls.at(-1).data.handoff)
  assert.equal(d.store.entries(b.id,'A').length,1)
  assert.equal(d.store.publication(b.id),undefined)
})

test('收尾不能借分页额外取得任何工程或历史文件',async t=>{
  const d=desk(t,({step,data})=>{
    if(step==='manager') return {action:'plan',tasks:plan.tasks.slice(0,1)}
    if(step==='read') return {summary:'核对'}
    if(step==='close') return {action:'inspect',result:data.receipts[0].record,files:['other.txt']}
  })
  const b=await d.send(d.project(),'测试')
  assert.equal(b.state,'blocked')
  assert.match(b.error,/收尾时/)
  assert.equal(d.calls.length,3)
  assert.equal(d.store.publication(b.id),undefined)
})

test('只读助手的普通 Markdown 结论可直接接续，长记忆有原文依据',async t=>{
  const report='# 资料结论\n\n'+large
  const fact='完整事实'+'春'.repeat(1900)+'记忆尾部'
  const d=desk(t,({step,data})=>{
    if (step==='manager') return {action:'plan',tasks:plan.tasks.slice(0,1),summary:'计划'.repeat(1200)}
    if (step==='read') return report
    if (step==='close') return {action:'inspect',result:data.receipts[0].record,offset:20490,length:8}
    if (step==='inspect') return {answer:data.result.summary,memory:fact}
  })
  const thread=d.project()
  const b=await d.send(thread,'只读检查')
  assert.equal(b.state,'done',b.error)
  assert.equal(d.store.entry(b.tasks[0].call).output,report)
  assert.ok(d.calls.at(-1).data.result.summary.includes('中间'))
  const memory=d.store.thread(thread).memory[0]
  assert.ok(memory.text.includes('#'+memory.cursor))
  assert.equal(JSON.parse(d.store.entry(memory.cursor).output).memory,fact)
})

test('只读助手返回文件指令时无法冒充自然语言回执',async t=>{
  const d=desk(t,({step})=>{
    if(step==='manager') return {action:'plan',tasks:plan.tasks.slice(0,1)}
    if(step==='read') return {summary:'文件',files:[{path:'bad.txt',text:'无效'}]}
  })
  const b=await d.send(d.project(),'仅检查')
  assert.equal(b.state,'blocked')
  assert.equal(d.store.publication(b.id),undefined)
  assert.equal(d.calls.length,2)
})

test('只读助手可直接返回数字结论，后续角色可按原文编号核对',async t=>{
  const d=desk(t,({step,data})=>{
    if (step==='manager') return plan
    if (step==='read' && data.id==='A') return '42'
    if (step==='read') return {action:'inspect',result:data.upstream[0].record}
    if (step==='inspect') {
      assert.equal(data.result.summary,'42')
      return '已复核'
    }
    if (step==='close') return {answer:'共 42 项',memory:''}
  })
  const b=await d.send(d.project(),'统计项目数量')
  assert.equal(b.state,'done',b.error)
  assert.equal(b.tasks[0].receipt,'42')
})
