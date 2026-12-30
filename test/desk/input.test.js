import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { desk, barrier } from './fixtures.js'
import { MAX_USER_INPUT_TEXT_CHARS as limit,inputCount,messageText,checkNativeInput } from '../../src/desk/input.js'
import { readBody } from '../../src/desk/transport.js'
import { handle,viewBatch } from '../../src/desk/views.js'
import { createDrafts } from '../../web/desk/commands.js'

test('输入框不会在粘贴时按 UTF-16 长度默默截断，码点边界与 Codex 一致',()=>{
  const html=readFileSync(new URL('../../web/desk/index.html',import.meta.url),'utf8')
  assert.doesNotMatch(html,/<textarea[^>]*maxlength/i)
  assert.equal(limit,1048576)
  assert.equal(inputCount('中文😀a\u0301'),5)
  assert.throws(()=>messageText(' \n\t '),/请输入/)
  assert.throws(()=>messageText('断\ud830'),/无法完整/)
  assert.throws(()=>messageText('断\0行'),/无法完整/)
  const exact='🌙'.repeat(limit)
  assert.equal(messageText(exact),exact)
  checkNativeInput(exact)
  assert.throws(()=>messageText(exact+'月'),/1048577/)
  assert.throws(()=>checkNativeInput(exact+'月'),/尚未发送/)
})

test('消息通过网关和 Runtime 两次 JSON 传输保留中文、表情和转义字符',async()=>{
  const text='中🌙\u0001'.repeat(100000)+'\u0002'.repeat(limit-300000)
  const data=Buffer.from(JSON.stringify({op:'command',body:{op:'send',text}}))
  const first=await readBody([data.subarray(0,417),data.subarray(417)])
  const second=await readBody([Buffer.from(JSON.stringify(first))])
  assert.equal(second.body.text,text)
  await assert.rejects(readBody([Buffer.from([34,255,34])]))
  await assert.rejects(readBody([Buffer.alloc(7*1024*1024)]),/传输上限/)
})

test('独立 Codex 对话原样发送最大长度的输入，列表折叠，原文完整，超限不建会话',async t=>{
  const d=desk(t)
  let sent
  d.rt.catalog=()=>[{id:'codex',available:true}]
  d.rt.broker.open=()=>({id:'offline-wire',model:'stub',canSteer:()=>false,
    async ask(text){sent=text;return {text:'已读'}},close(){}})
  const original='   '+('云'.repeat(limit-6))+'🌙\n '
  const send=text=>d.command('send',{text,client:'codex'})
  assert.throws(()=>send(original+'🌙'),/1048577/)
  assert.equal(d.store.threads().length,0)
  assert.equal(sent,undefined)
  const {thread,batch}=send(original)
  const b=await d.rt.wait(batch)
  assert.equal(b.state,'done',b.error)
  assert.equal(sent,original)
  const row=viewBatch(d.rt,b)
  assert.equal(row.characters,limit)
  assert.equal(row.inputId,b.user)
  assert.equal(row.input.length,2048)
  assert.equal((await handle(d.rt,{op:'record',thread,id:b.user})).input,original)
  assert.equal((await handle(d.rt,{op:'state',thread})).inputLimit,limit)
})

test('普通输入和即时补话共用单条码点上限，超限不记为已送达',async t=>{
  const pause=barrier()
  const d=desk(t,async ({signal})=>{await pause.hold(signal);return '结束'},{steer:async()=>{}})
  const thread=d.project()
  const {batch}=d.command('send',{thread,client:'alpha',text:'开始'})
  await pause.reached
  const text='甲'.repeat(limit-1)+'🌙'
  assert.throws(()=>d.command('note',{thread,batch,text:text+'a'}),/1048577/)
  assert.equal(d.steers.length,0)
  const note=d.command('note',{thread,batch,text})
  pause.release()
  const b=await d.rt.wait(batch)
  assert.equal(b.state,'done',b.error)
  assert.equal(d.steers.length,1)
  assert.equal(d.steers[0].text,text)
  assert.equal(d.store.entry(note.note).input,text)
  assert.equal(viewBatch(d.rt,b).notes[0].characters,limit)
})

test('浏览器草稿空间不足时只暂存内存，保留命令编号和最新输入，恢复后正常落库',()=>{
  const items=new Map([['uniai.pendingCommand','保留'],['draft','旧消息']])
  let warnings=0,full=true
  const drafts=createDrafts({setItem(k,v){if(full)throw new Error('quota');items.set(k,v)},
    getItem:key=>items.get(key),removeItem:key=>items.delete(key)},()=>warnings++)
  drafts.setItem('draft','长消息')
  drafts.setItem('draft','长消息尾')
  assert.equal(drafts.getItem('draft'),'长消息尾')
  assert.equal(items.has('draft'),false)
  assert.equal(items.get('uniai.pendingCommand'),'保留')
  assert.equal(warnings,1)
  full=false
  drafts.setItem('draft','最后一版')
  assert.equal(items.get('draft'),'最后一版')
  drafts.setItem('draft','')
  assert.ok(!drafts.getItem('draft'))
})

test('长原文可按字符段查询，跨客户端带首尾，其他项目与本批都无法按编号读取',async t=>{
  const d=desk(t,()=>({answer:'答复开头'+'海'.repeat(8000)+'最终以周五为准',memory:''}))
  const thread=d.project()
  const input='开头'+'海'.repeat(240000)+'🌙末尾'
  const original=await d.send(thread,input)
  const next=await d.send(thread,'回想一下','beta')
  const h=d.calls.at(-1).data.handoff
  assert.match(h.history[0].text,/开头.*🌙末尾/s)
  assert.match(h.history[1].text,/答复开头.*最终以周五为准/s)
  const page=(pos,len)=>d.store.historyPage(thread,next.id,original.user,{offset:pos,length:len})
  const first=page(0,3)
  assert.equal(first.text,'开头海')
  assert.equal(first.next,3)
  assert.equal(first.total,240005)
  const last=page(first.total-3,3)
  assert.equal(last.text,'🌙末尾')
  assert.ok(!last.next)
  assert.throws(()=>page(first.total,10),/偏移/)
  assert.throws(()=>page(-1,1),/分页/)
  assert.throws(()=>d.store.historyPage('other',next.id,original.user,{}),/禁止/)
  assert.throws(()=>d.store.historyPage(thread,next.id,next.user,{}),/禁止/)
})

test('已完成的只读答复按版本和证据验收，不因旧 120 万 UTF-16 单位保护值失败',async t=>{
  const long='可核实结论：'+'🪁'.repeat(610000)+'保留尾部'
  const d=desk(t,({step,data})=>{
    if(step==='manager') return {action:'plan',tasks:[{id:'r',role:'核查',kind:'read',brief:'交付长文'}]}
    if(step==='read') return long
    if(step==='close') {
      assert.equal(data.receipts.length,1)
      assert.ok(data.receipts[0].summary.includes('保留尾部'))
      return {answer:'留存完整',memory:''}
    }
  })
  const b=await d.send(d.project(),'查一篇长文')
  assert.equal(b.state,'done',b.error)
  assert.ok(b.tasks[0].longReceipt)
  assert.ok(d.store.entry(b.tasks[0].call).output===long)
})
