import test from 'node:test'
import assert from 'node:assert/strict'
import { createOutputs } from '../../web/desk/outputs.js'

const item = {thread:'project-a',batch:'batch-a',revision:'b'.repeat(64),hash:'c'.repeat(64),
  title:'临时 <b>工程</b>',name:'docs/readme.html',time:123456,status:'verified',action:'modified',bytes:12}
const text = '<script>test()</script>\r\n纯文本 🎨'
const result = (items = [item]) => ({threads:[{id:item.thread,title:item.title}],items,unavailable:0})

// Tiny DOM substitute for the drawer and browser downloads. No visible
// browser, filesystem, network, clipboard or native applications are used.
function drawer(t,respond) {
  const previous = globalThis.document
  const calls = [], sections = [], downloads = [], notices = [], selected = []
  const elements = {'drawer-content':{scrollTop:0}}
  let blob
  globalThis.document = {
    getElementById:id => elements[id],
    body:{append() {}},
    createElement:tag => {
      assert.equal(tag,'a')
      return {click() { downloads.push({blob,filename:this.download}) },remove() {}}
    }
  }
  t.after(() => {
    if (previous === undefined) delete globalThis.document
    else globalThis.document = previous
  })
  t.mock.method(URL,'createObjectURL',value => { blob = value; return 'blob:temporary' })
  t.mock.method(URL,'revokeObjectURL',() => {})
  const ui = createOutputs({
    async api(op,req) {
      calls.push({op,...req})
      if (respond) return respond(op,req)
      return op === 'outputs' ? result() : {...item,text}
    },
    side(title,html,options) {
      assert.equal(title,'产出')
      assert.equal(options.op,'outputs')
      sections.push(html)
      for (const [,id] of html.matchAll(/ id="([^"]+)"/g)) elements[id] = {value:''}
      elements['drawer-content'].scrollTop = 0
    },
    toast:message => notices.push(message),
    select:id => selected.push(id)
  })
  return {...ui,act:(op,index = 0) => ui.act({dataset:{op,index:String(index)}}),
    elements,sections,calls,downloads,notices,selected,html:() => sections.at(-1)}
}

test('产出抽屉只显示转义正文，回到列表保留位置，导出时按版本重新核验并保留原始换行', async t => {
  const ui = drawer(t)
  await ui.open()
  assert.ok(!ui.html().includes('<b>工程</b>'))
  assert.ok(ui.html().includes('&lt;b&gt;工程&lt;/b&gt;'))
  ui.elements['drawer-content'].scrollTop = 123
  await ui.act('output-view')
  assert.ok(ui.html().includes('&lt;script&gt;'))
  assert.ok(!ui.html().includes('<script>'))
  await ui.act('output-save')
  const expected = {op:'output-text',thread:item.thread,batch:item.batch,revision:item.revision,name:item.name}
  assert.deepEqual(ui.calls.slice(-2),[expected,expected])
  assert.deepEqual(ui.downloads.map(row => row.filename),['readme.html-bbbbbbbbbbbb.txt'])
  assert.equal(await ui.downloads[0].blob.text(),text)
  assert.match(ui.downloads[0].blob.type,/text\/plain/)
  await ui.act('output-back')
  assert.equal(ui.elements['drawer-content'].scrollTop,123)
  await ui.act('output-thread')
  assert.deepEqual(ui.selected,[item.thread])
})

test('日期、对话和关键词一同传递，翻页沿用筛选条件，删除没有正文入口', async t => {
  const ui = drawer(t,(_,req) => req.before ?
    result([{...item,batch:'older',name:'old.txt',action:'deleted',hash:null}]) : {...result(),next:27})
  await ui.open(item.thread)
  ui.elements['output-thread'].value = item.thread
  ui.elements['output-date'].value = '2026-12-24'
  ui.elements['output-query'].value = '回执'
  await ui.act('output-find')
  await ui.act('output-more')
  const request = {op:'outputs',thread:item.thread,date:'2026-12-24',query:'回执'}
  assert.deepEqual(ui.calls.slice(-2),[request,{...request,before:27}])
  assert.ok(ui.html().includes('old.txt'))
  assert.equal(ui.html().match(/data-op="output-save"/g).length,1)
  await ui.act('output-save',1)
  assert.equal(ui.calls.length,3)
  assert.deepEqual(ui.downloads,[])
})

test('关闭抽屉后不补开迟到的正文或下载，错版本和候选清单都不能冒充已核验产出', async t => {
  let gate = Promise.withResolvers(), candidate = false
  const ui = drawer(t,op => op === 'outputs' ?
    result(candidate ? [{...item,status:'candidate'}] : [item]) : gate.promise)
  for (const op of ['output-view','output-save']) {
    await ui.open()
    const request = ui.act(op)
    const count = ui.sections.length
    delete ui.elements['output-panel']
    gate.resolve({...item,text})
    await request
    assert.equal(ui.sections.length,count)
    gate = Promise.withResolvers()
  }
  await ui.open()
  gate.resolve({...item,text,revision:'d'.repeat(64)})
  await assert.rejects(ui.act('output-save'),/版本已变化/)
  assert.equal(ui.downloads.length,0)
  candidate = true
  await ui.open()
  assert.match(ui.html(),/未核验/)
  assert.doesNotMatch(ui.html(),/output-save/)
})
