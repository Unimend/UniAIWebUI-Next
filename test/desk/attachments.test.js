import test from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {setImmediate as tick} from 'node:timers/promises'
import {desk} from './fixtures.js'
import {handle} from '../../src/desk/views.js'
import {promptAttachments,validateAttachments} from '../../src/desk/attachments.js'
import {AcpSession} from '../../src/providers/acp.js'
import {CodexSession} from '../../src/providers/codex.js'
import {attachmentCards,checkSelection,createAttachments} from '../../web/desk/attachments.js'
import {createCommands,createDrafts} from '../../web/desk/commands.js'

// Transparent, one-pixel PNG fixture. No authentication or client launch.
const png={name:'布局.png',mimeType:'image/png',data:'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='}
const file=(content,name='约定.md')=>({name,mimeType:'text/plain',data:Buffer.from(content).toString('base64')})
const note=file('纸船-ATTACHMENT-134')
const image={type:'image',data:png.data,mimeType:png.mimeType}
const call={signal:new AbortController().signal,onText(){},attachments:[image,{type:'text',text:'文字'}]}

test('原件只接受受限字节、已声明图片和 UTF-8 文本，拒绝超限、路径、疑似凭据及异常编码',()=>{
  const items=validateAttachments([note,png])
  assert.equal(items[0].bytes.toString(),'纸船-ATTACHMENT-134')
  assert.equal(items[1].meta.name,png.name)
  assert.equal(items[1].meta.size,Buffer.from(png.data,'base64').length)
  for(const candidate of [
    null,{},[null],[{...png,path:'/tmp/xx'}],[{...png,data:'https://example.invalid/test.png'}],
    [{...png,mimeType:'image/jpeg'}],[{...note,mimeType:'image/png',name:'file.png'}],
    [file('<svg/>','x.svg')],[file('.','a/../b.txt')],[file('.','.env')],[file('.','credentials.json')],
    [file('password="abcde123456789"')],[file('foo\u0000')],[file(Buffer.from([0xff,0xfb]))],
    [file('a'.repeat(192*1024+1))],Array(7).fill(png),Array(3).fill(file('a'.repeat(192*1024))),
    [{...png,data:png.data+'=='}],[{...note,data:'A'.repeat(6*1024*1024)}]
  ]) assert.throws(()=>validateAttachments(candidate))
  assert.throws(()=>checkSelection([{name:'payroll.xlsx',size:17}]))
  assert.throws(()=>checkSelection([{name:'a.png',size:4*1024*1024+1}]))
})

test('原文和附件原件一并提交，去重、重启、跨端、工作台原件读取及尝试改动后的校验',async t=>{
  let first=true
  const d=desk(t,({step})=>{
    if (step==='manager' && first) {
      first=false
      return {action:'inspect',folder:''}
    }
    if (step==='inspect')return {action:'work',summary:'单独核对',tasks:[{id:'readA',role:'分析',kind:'read',brief:'只读列表'}]}
    if (step==='read')return '检查完毕'
    return {answer:'已完成'}
  })
  const thread=d.project(),seen=[]
  const open=d.rt.broker.open
  d.rt.broker.open=async(...args)=>{
    const session=await open(...args)
    const ask=session.ask.bind(session)
    session.ask=async(input,opts)=>{
      seen.push({stage:opts.step,attachments:opts.attachments})
      return ask(input,opts)
    }
    return session
  }
  const cmd={thread,client:'alpha',op:'send',text:'参考附件',key:randomUUID(),attachments:[note,png]}
  const acknowledged=d.rt.command(cmd)
  assert.deepEqual(d.rt.command(cmd),{...acknowledged,replay:true})
  assert.throws(()=>d.rt.command({...cmd,attachments:[png]}),/编号/)
  const done=await d.rt.wait(acknowledged.batch)
  assert.equal(done.state,'done',done.error)
  assert.equal(done.tasks.length,1)
  assert.match(seen[0].attachments[1].text,/布局\.png/)
  assert.deepEqual(seen[0].attachments[2],image)
  assert.match(seen[0].attachments[0].text,/纸船-ATTACHMENT-134/)
  assert.ok(seen.slice(1).every(call=>!call.attachments))
  assert.ok(d.calls.every(c=>!c.input.includes('ATTACHMENT-134') && !c.input.includes(png.data)))
  assert.equal(d.store.one('SELECT count(*) AS n FROM message_files').n,2)
  const firstState=await handle(d.rt,{op:'state',thread})
  assert.deepEqual(firstState.batches[0].attachments.map(f=>f.name),[note.name,png.name])
  assert.ok(!JSON.stringify(firstState).includes(png.data))
  const download=(id,position)=>handle(d.rt,{op:'attachment',thread:id,batch:done.id,position})
  assert.deepEqual(await download(thread,1),png)
  await assert.rejects(download(thread,-1),/不属于/)
  const other=d.command('practice',{client:'alpha'}).thread
  await assert.rejects(download(other,1),/不属于/)
  await d.restart()
  assert.deepEqual(await download(thread,0),note)
  const req={thread,text:'请继续',client:'beta',attachments:[file('新资料')]}
  const view=d.rt.preview(req)
  assert.ok(view.required)
  assert.ok(!view.text.includes('ATTACHMENT-134')&&!view.text.includes(png.name))
  const handoff={digest:view.digest,range:view.range}
  assert.throws(()=>d.command('send',{...req,attachments:[png],handoff}),/重新确认/)
  assert.throws(()=>d.command('send',{...req,attachments:undefined,handoff}),/重新确认/)
  assert.equal((await d.rt.wait(d.command('send',{...req,handoff}).batch)).state,'done')
  const messages=d.store.entries(done.id)
  assert.ok(!JSON.stringify(messages).includes(png.data))
  d.store.exec('UPDATE message_files SET body=? WHERE record=? AND position=0',Buffer.from('changed'),done.user)
  await assert.rejects(download(thread,0),/内容已变化/)
  assert.throws(()=>promptAttachments(d.store,done),/内容已变化/)
})

test('独立聊天可单发图片，错误附件不新增对话，补话拒绝静默忽略附件',async t=>{
  const d=desk(t,()=> '已收到')
  assert.throws(()=>d.command('send',{client:'alpha',text:'',attachments:[file('test','bad.exe')]}))
  assert.equal(d.store.threads().length,0)
  const result=d.command('send',{client:'alpha',text:'',attachments:[png]})
  const b=await d.rt.wait(result.batch)
  assert.equal(b.state,'done',b.error)
  assert.equal(d.store.entry(b.user).input,'请查看这次发送的附件。')
  assert.deepEqual(await handle(d.rt,{op:'attachment',...result,position:0}),png)
  assert.throws(()=>d.command('note',{...result,text:'继续',attachments:[png]}),/补话仅支持文本/)
})

test('管家发送前发现客户端不支持图片，明确未发出，保留可恢复的原件，不更换原生段',async t=>{
  const d=desk(t,({client})=>{
    if (client==='beta')throw Object.assign(new Error('未声明图片能力'),{notDispatched:true})
    return '已收到'
  })
  const before=await d.send(undefined,'留在甲端')
  const thread=before.thread
  const request={thread,client:'beta',text:'查看图片',attachments:[png,note]}
  const {range,digest}=d.rt.preview(request)
  const failed=await d.rt.wait(d.command('send',{...request,handoff:{range,digest}}).batch)
  assert.equal(failed.notDispatched,true)
  assert.equal(d.store.thread(thread).client,'alpha')
  await d.restart()
  const state=await handle(d.rt,{op:'state',thread})
  const row=state.batches.find(b=>b.id===failed.id)
  assert.ok(row.terminal && row.notDispatched)
  assert.equal(row.input,request.text)
  assert.deepEqual(await handle(d.rt,{op:'attachment',thread,batch:row.id,position:0}),png)
  assert.deepEqual(await handle(d.rt,{op:'attachment',thread,batch:row.id,position:1}),note)
  assert.ok(!d.rt.preview({thread,client:'alpha',text:'继续'}).required)
})

test('Codex 正文加附件超过输入上限时，本轮不发送，长草稿原件可取回',async t=>{
  const d=desk(t)
  d.rt.catalog=()=>[{id:'codex',available:true}]
  const text='a'.repeat(1<<20)
  const {thread,batch}=d.command('send',{client:'codex',text,attachments:[note]})
  const b=await d.rt.wait(batch)
  assert.equal(d.calls.length,0)
  assert.equal(b.notDispatched,true)
  assert.match(b.error,/上限/)
  const state=await handle(d.rt,{op:'state',thread})
  assert.equal((await handle(d.rt,{op:'record',thread,id:state.batches[0].inputId})).input,text)
  assert.deepEqual(await handle(d.rt,{op:'attachment',thread,batch,position:0}),note)
})

test('ACP 客户端有图片能力时传递原生内容块，缺少声明时不出站',async()=>{
  for(const accepts of [false,true]){
    const acp=Object.create(AcpSession.prototype)
    const sent=[]
    acp.rpc=async(method,params)=>{
      if (method==='initialize')return {protocolVersion:1,agentCapabilities:accepts?{promptCapabilities:{image:true}}:{}}
      sent.push({method,params})
      return {stopReason:'end_turn'}
    }
    await acp.initialize('gemini')
    acp.id='session'
    if (accepts) {
      await acp.ask('问题',call)
      assert.deepEqual(sent,[{method:'session/prompt',params:{sessionId:'session',prompt:[{type:'text',text:'问题'},...call.attachments]}}])
    } else {
      await assert.rejects(acp.ask('问题',call),e=>e.notDispatched && /图片/.test(e.message))
      assert.equal(sent.length,0)
      await acp.ask('问题',{...call,attachments:[call.attachments[1]]})
      assert.deepEqual(sent[0].params.prompt,[{type:'text',text:'问题'},call.attachments[1]])
    }
  }
})

test('Codex 以当前模型核对图像输入能力，原生 data URL 不泄露路径，仅本轮发送',async()=>{
  const c=Object.create(CodexSession.prototype)
  c.id='temp'
  c.modelId='text-model'
  const dispatched=[]
  c.rpc=async(method,params)=>{
    if (method==='model/list')return {data:[
      {model:'text-model',inputModalities:['text']},{model:'vision',inputModalities:['text','image']}]}
    assert.equal(method,'turn/start')
    dispatched.push(params.input)
    return {turn:{id:'v'+dispatched.length,status:'completed',items:[{type:'agentMessage',id:'a',phase:'final_answer',text:'ok'}]}}
  }
  await assert.rejects(c.ask('问题',call),e=>e.notDispatched && /图片/.test(e.message))
  assert.equal(dispatched.length,0)
  await c.ask('问题',{...call,model:'vision'})
  await c.ask('继续',{...call,attachments:[]})
  assert.deepEqual(dispatched,[[
    {type:'text',text:'问题'},{type:'image',url:'data:image/png;base64,'+png.data},{type:'text',text:'文字'}
  ],[{type:'text',text:'继续'}]])
})

function memoryStorage(){
  const data=new Map()
  return {data,getItem:k=>data.get(k)??null,setItem:(k,v)=>data.set(k,v),removeItem:k=>data.delete(k)}
}

test('断线核对草稿也包含附件，命令回执只存指纹不存大段内容', async()=>{
  const storage=memoryStorage()
  const cfg={storage,send:async()=>{throw new Error('断开')},lookup:async()=>({accepted:true,result:{thread:'t',batch:'b'}})}
  const body={op:'send',text:'a',client:'alpha',attachments:[png],model:'vision',handoff:{digest:'d'}}
  await assert.rejects(createCommands(cfg).command(body),e=>e.uncertain)
  assert.ok(![...storage.data.values()].some(x=>x.includes(png.data)))
  const receipt=await createCommands(cfg).recover()
  const basic={op:'send',text:'a',client:'alpha'}
  assert.equal(await receipt.matchesDraft({...basic,attachments:[png]}),true)
  assert.equal(await receipt.matchesDraft(basic),false)
  assert.equal(await receipt.matchesDraft({...basic,attachments:[note]}),false)
})

test('输入栏选取、拖放、粘贴、预览、移除、切换对话、重载与失败回填均只操作当前草稿',async t=>{
  const saved={document:globalThis.document,Image:globalThis.Image,FileReader:globalThis.FileReader}
  t.after(()=>{for(const [k,v] of Object.entries(saved))if(v===undefined)delete globalThis[k];else globalThis[k]=v})
  const node=()=>Object.assign(new EventTarget(),{value:'',innerHTML:'',focus(){},classList:{remove(){},toggle(){}},closest(){return true}})
  const dom=Object.fromEntries(['attachment-picker','add-attachment','draft-attachments','composer','text','modal'].map(id=>[id,node()]))
  globalThis.document=Object.assign(node(),{getElementById:id=>dom[id]})
  globalThis.Image=class{naturalWidth=1;naturalHeight=1;async decode(){}}
  globalThis.FileReader=class{readAsDataURL(f){this.result='data:'+f.mimeType+';base64,'+f.data;this.onload()}}
  const storage=memoryStorage()
  let key='chat-a',warning='',modal=''
  const config={api:async()=>note,drafts:createDrafts(storage,()=>{}),toast:msg=>warning=msg,
    showModal:(_kind,_name,html)=>modal=html,slot:()=>key,selected:()=>key,blocked:()=>false,recipient:()=>'Gemini',
    batch:()=>({input:'请求内容',attachments:[note],notDispatched:true}),resize:()=>uploads.sync()}
  const uploads=createAttachments(config)
  const clipboard={files:[png]}
  dom.text.dispatchEvent(Object.assign(new Event('paste'),{clipboardData:clipboard}))
  await tick()
  assert.match(dom['draft-attachments'].innerHTML,/布局.png/)
  document.dispatchEvent(Object.assign(new Event('drop'),{dataTransfer:{files:[note]}}))
  await tick()
  assert.deepEqual(uploads.payload().attachments,[png,note])
  const click=(fileAction,position,batch)=>{document.dataset={fileAction,position,batch};document.closest=()=>document;document.dispatchEvent(new Event('click'))}
  click('preview','0')
  assert.match(modal,/data:image\/png;base64/)
  click('remove','0')
  assert.deepEqual(uploads.payload().attachments,[note])
  key='chat-b';uploads.sync()
  assert.deepEqual(uploads.payload(),{})
  dom['attachment-picker'].click=()=>{}
  dom['add-attachment'].onclick()
  dom['attachment-picker'].files=[png]
  dom['attachment-picker'].onchange()
  await tick()
  assert.deepEqual(uploads.payload().attachments,[png])
  key='chat-a';uploads.sync()
  assert.deepEqual(uploads.payload().attachments,[note])
  assert.equal(warning,'')
  uploads.clear(key,[note]);uploads.sync()
  click('restore',undefined,'b')
  await tick()
  assert.equal(dom.text.value,'请求内容')
  assert.deepEqual(uploads.payload().attachments,[note])
  key='invalid'
  storage.setItem(key+'.files',JSON.stringify([{...note,size:10}]))
  assert.equal(uploads.sync().damaged,true)
  assert.throws(()=>uploads.payload(),/无法读取/)
  click('discard')
  assert.deepEqual(uploads.payload(),{})
  key='chat-a';uploads.sync()
  const restored=createAttachments({...config,drafts:createDrafts(storage,()=>{})})
  assert.deepEqual(restored.payload().attachments,[note])
  const html=attachmentCards([{name:'<x>.md',mimeType:'text/plain',size:2}],'b')
  assert.match(html,/&lt;x&gt;/)
  assert.ok(!html.includes('<x>'))
})
