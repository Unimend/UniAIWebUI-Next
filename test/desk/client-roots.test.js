import test from 'node:test'
import assert from 'node:assert/strict'
import {existsSync,mkdirSync,readFileSync,renameSync,writeFileSync} from 'node:fs'
import {dirname,join} from 'node:path'
import {handle} from '../../src/desk/views.js'
import {barrier,desk} from './fixtures.js'

// Use the real Runtime and a fresh database. Only the injected mock sees
// these profiles. No client discovery, account or production tree is needed.
function isolated(t,reply=()=>'收到',options={}) {
  const opens=[]
  const d=desk(t,reply,{...options,opened:item=>opens.push(item)})
  d.opens=opens
  return d
}
function revoke(profile) {
  const marker=join(dirname(profile.root),'binding')
  renameSync(marker,marker+'-held')
}
function independent(d) {
  for (const {client,profile,root} of d.opens) {
    assert.equal(root,profile.root)
    assert.equal(profile.zone,'test')
    assert.equal(profile.client,client)
    assert.ok(root.startsWith(join(d.store.root,'native','test',client)+'/'))
    for (const name of ['home','cwd','config','sqlite','tmp','xdg'])
      assert.ok(profile[name].startsWith(root+'/'))
  }
  const distinct=new Set(d.opens.map(item=>item.id))
  assert.equal(new Set(d.opens.map(item=>item.root)).size,distinct.size)
  for (const id of distinct) {
    const same=d.opens.filter(item=>item.id===id)
    for (const item of same.slice(1)) {
      assert.equal(item.previous?.id,id)
      assert.deepEqual(item.profile,same[0].profile)
    }
  }
}
const bound=(d,thread,role='manager',client='alpha')=>
  d.store.verifiedSession(d.store.thread(thread),role,client)
async function renew(d,thread) {
  const request={thread,client:'alpha',text:'重新开始',range:'none'}
  const view=d.rt.preview(request)
  assert.equal(view.mode,'renew')
  const {batch}=d.command('send',{...request,handoff:{range:view.range,digest:view.digest}})
  return d.rt.wait(batch)
}

test('同项目未换端重启沿用原生段，其他项目、客户端和主动新段各有空白目录',async t=>{
  const d=isolated(t)
  const thread=d.project()
  const first=await d.send(thread,'第一轮')
  const original=bound(d,thread)
  assert.equal(original.id,first.session)
  const marker=profile=>join(profile.home,'test-only')
  writeFileSync(marker(d.opens[0].profile),'仅属于第一段')
  assert.equal((await d.send(thread,'第二轮')).session,original.id)
  assert.equal(d.opens.length,1)
  await d.restart()
  assert.equal((await d.send(thread,'第三轮')).session,original.id)
  assert.equal(d.opens.at(-1).previous.nativeProof,original.nativeProof)
  assert.equal(readFileSync(marker(d.opens.at(-1).profile),'utf8'),'仅属于第一段')

  const path=join(dirname(d.path),'另一个临时工程')
  mkdirSync(path)
  const other=d.command('open',{path,client:'alpha'}).thread
  const alternate=await d.send(other,'另一个项目')
  assert.equal(d.opens.at(-1).project,other)
  const beta=await d.send(thread,'换端','beta')
  assert.equal((await d.send(thread,'切回')).session,original.id)

  const fresh=await renew(d,thread)
  assert.equal(fresh.state,'done',fresh.error)
  assert.equal(new Set([original.id,alternate.session,beta.session,fresh.session]).size,4)
  for (const opened of d.opens.filter(item=>item.id!==original.id)) {
    assert.equal(opened.previous,undefined)
    assert.equal(existsSync(marker(opened.profile)),false)
  }
  assert.notEqual(bound(d,thread).nativeProof,original.nativeProof)
  await d.restart()
  assert.equal((await d.send(thread,'继续新段')).session,fresh.session)
  assert.equal((await d.send(other,'继续另一个项目')).session,alternate.session)
  independent(d)
})

test('无工程的独立聊天互不借用根目录，重启可各自续聊',async t=>{
  const d=isolated(t)
  const one=await d.send(undefined,'相同的开头')
  const two=await d.send(undefined,'相同的开头')
  assert.notEqual(one.thread,two.thread)
  assert.notEqual(one.session,two.session)
  await d.restart()
  assert.equal((await d.send(two.thread,'接续')).session,two.session)
  assert.equal((await d.send(one.thread,'接续')).session,one.session)
  assert.ok(d.calls.every(call=>call.step==='chat'))
  independent(d)
})

for (const kind of ['缺少证明的老编号','复用其他项目证明','丢失目录证明']) {
  test(kind+'不触发自动续聊或选项查询，明确确认后另建新段',async t=>{
    const d=isolated(t)
    const thread=d.project()
    await d.send(thread,'原来的对话')
    const original=bound(d,thread)
    let queries=0
    const current=d.rt.broker.connections.get([thread,'manager','alpha'].join(':'))
    current.session.options=async ()=>{queries++;return {status:'available',models:[]}}
    assert.equal((await d.rt.options('alpha',thread)).status,'available')
    if (kind==='缺少证明的老编号') {
      d.store.bind(thread,'manager','alpha',{id:original.id,cursor:original.cursor})
    } else if (kind==='复用其他项目证明') {
      const path=join(dirname(d.path),'另一个临时工程')
      mkdirSync(path)
      const other=d.command('open',{path,client:'alpha'}).thread
      await d.send(other,'另一个项目')
      d.store.bind(thread,'manager','alpha',{...original,nativeProof:bound(d,other).nativeProof})
    } else revoke(d.opens[0].profile)
    const before=[d.opens.length,d.calls.length]
    const request={thread,client:'alpha',text:'继续'}
    const checkBlocked=()=>{
      assert.equal(bound(d,thread),undefined)
      assert.equal(d.rt.preview(request).mode,'renew')
      assert.throws(()=>d.command('send',request),/预览/)
      assert.deepEqual([d.opens.length,d.calls.length],before)
    }
    checkBlocked()
    await d.rt.options('alpha',thread)
    assert.equal(queries,1)
    await d.restart()
    checkBlocked()
    const fresh=await d.send(thread,request.text)
    assert.equal(fresh.state,'done',fresh.error)
    assert.equal(d.opens.at(-1).previous,undefined)
    assert.notEqual(fresh.session,original.id)
    assert.equal(bound(d,thread).id,fresh.session)
    independent(d)
  })
}

for (const source of ['磁盘','账本']) for (const immediate of [true,false]) {
  test('已打开的原生段在'+source+'证明失效后阻止'+(immediate?'即时':'排队')+'补话及回写',async t=>{
    const gate=barrier()
    const d=isolated(t,async ({data,signal})=>{
      if (data.request==='暂停') await gate.hold(signal)
      return '收到'
    },{steer:immediate?async ()=>{}:undefined})
    const thread=d.project()
    assert.equal((await d.send(thread,'先建立绑定')).state,'done')
    const cmd=d.command('send',{thread,client:'alpha',text:'暂停'})
    await gate.reached
    const old=d.store.session(thread,'manager','alpha')
    if (source==='磁盘') revoke(d.opens[0].profile)
    else d.store.bind(thread,'manager','alpha',{...old,invalid:true})
    const revoked=d.store.session(thread,'manager','alpha')
    try { d.command('note',{...cmd,text:'禁止发往过期会话'}) }
    finally { gate.release() }
    const b=await d.rt.wait(cmd.batch)
    assert.equal(d.steers.length,0)
    assert.deepEqual(d.calls.map(c=>c.step),['manager','manager'])
    assert.equal(b.state,'blocked',b.error)
    assert.equal(b.notes[0].status,'stopped')
    assert.deepEqual(d.store.session(thread,'manager','alpha'),revoked)
  })
}

function deliver({step,data}) {
  if (step==='manager' && data.request==='开发')
    return {action:'plan',tasks:[{id:'A',role:'作者',kind:'write',brief:'创建样例',paths:['demo.txt']}]}
  if (step==='write') return {summary:'样例就绪',files:[{path:'demo.txt',text:'样例'}]}
  if (step==='review') return {verdict:'pass',summary:'核验通过'}
  if (step==='close') return {answer:'已核验',receipt:data.delivery.receipt,memory:'样例已交付'}
  return '收到'
}
async function proposed(d,thread) {
  const b=await d.send(thread,'开发')
  assert.equal(b.state,'approval',b.error)
  assert.equal(existsSync(join(d.path,'demo.txt')),false)
  return {thread,batch:b.id,revision:b.proposal.revision}
}

test('开发、审查与管家在同一客户端各有独立根，重启后按原版审批并由原管家收尾',async t=>{
  const d=isolated(t,deliver)
  const thread=d.project()
  const args=await proposed(d,thread)
  const b=d.store.batch(args.batch)
  assert.equal(d.opens.length,3)
  assert.equal(new Set(d.opens.map(item=>item.id)).size,3)
  for (const task of [b.tasks[0],b.reviewer]) {
    const role=bound(d,thread,b.id+'/'+task.id)
    assert.equal(role.id,task.session)
    assert.equal(role.cursor,task.call)
  }
  const manager=bound(d,thread)
  await d.restart()
  d.command('approve',args)
  const done=await d.rt.wait(b.id)
  assert.equal(done.state,'done',done.error)
  assert.equal(done.verified.revision,args.revision)
  assert.equal(readFileSync(join(d.path,'demo.txt'),'utf8'),'样例')
  assert.equal(d.calls.at(-1).step,'close')
  assert.equal(d.calls.at(-1).id,manager.id)
  assert.equal(d.opens.at(-1).previous.nativeProof,manager.nativeProof)
  assert.equal(bound(d,thread).nativeProof,manager.nativeProof)
  independent(d)
})

test('上一批被拒后，同名助手在新批次使用新根，只有管家沿用原绑定',async t=>{
  const d=isolated(t,deliver)
  const thread=d.project()
  const first=await proposed(d,thread)
  d.command('reject',first)
  const second=await proposed(d,thread)
  const a=d.store.batch(first.batch),b=d.store.batch(second.batch)
  assert.equal(a.session,b.session)
  assert.equal(a.tasks[0].id,b.tasks[0].id)
  assert.equal(a.reviewer.id,b.reviewer.id)
  assert.equal(d.opens.length,5)
  assert.equal(new Set(d.opens.map(item=>item.id)).size,5)
  independent(d)
})

for (const step of ['manager','write','review']) {
  test('审批前 '+step+' 的目录证明失效，拒绝落盘和收尾',async t=>{
    const d=isolated(t,deliver)
    const args=await proposed(d,d.project())
    const actor=d.calls.find(call=>call.step===step)
    revoke(d.opens.find(item=>item.id===actor.id).profile)
    assert.throws(()=>d.command('approve',args),/会话|回执/)
    assert.equal(d.store.publication(args.batch),undefined)
    assert.equal(existsSync(join(d.path,'demo.txt')),false)
    assert.deepEqual(d.calls.map(c=>c.step),['manager','write','review'])
  })
}

test('协作端补收尾新开独立根，不触及该端已有的管家会话，也不重复写入',async t=>{
  const d=isolated(t,call=>{
    if (call.step==='close' && call.client==='alpha') throw new Error('模拟收尾中断')
    return deliver(call)
  })
  const thread=d.project('beta')
  await d.send(thread,'建立协作端会话','beta')
  const manager=bound(d,thread,'manager','beta')
  d.command('permission',{thread,permission:'confirm',collaborators:['beta']})
  const args=await proposed(d,thread)
  d.command('approve',args)
  assert.equal((await d.rt.wait(args.batch)).state,'memory-pending')
  const publication=d.store.publication(args.batch)
  await d.restart()
  d.command('finish',{...args,client:'beta'})
  const done=await d.rt.wait(args.batch)
  assert.equal(done.state,'done',done.error)
  const report=bound(d,thread,args.batch+'/report','beta')
  assert.equal(done.reportSession,report.id)
  assert.notEqual(report.id,manager.id)
  assert.deepEqual(bound(d,thread,'manager','beta'),manager)
  assert.equal(d.opens.at(-1).previous,undefined)
  assert.deepEqual(d.store.publication(args.batch),publication)
  independent(d)
})

for (const invalidate of [false,true]) {
  test(invalidate?'摘要目录证明失效即停，不采用该段或继续派发':'阶段摘要每一段使用新根，重启后仍接回原有管家',async t=>{
    const d=isolated(t,({step,data})=>{
      if (step==='stage-summary') {
        if (invalidate) revoke(d.opens.at(-1).profile)
        return '完成第 '+data.index+' 段'
      }
      return data.request==='长材料'?'材料'.repeat(6000):'收到'
    })
    const thread=d.project()
    for (const text of ['长材料','近期消息']) assert.equal((await d.send(thread,text)).state,'done')
    const manager=bound(d,thread)
    const summary=()=>handle(d.rt,{op:'summary-state',thread})
    const {plan}=await summary()
    assert.ok(plan.parts>1)
    const {job}=d.command('stage-summary',{thread,client:'alpha',digest:plan.digest})
    const result=await d.rt.waitSummary(thread,job)
    const count=invalidate?1:plan.parts
    assert.equal(result.state,invalidate?'failed':'done',result.error)
    assert.equal(Boolean((await summary()).latest),!invalidate)
    assert.equal(d.calls.filter(c=>c.step==='stage-summary').length,count)
    assert.equal(d.opens.length,count+1)
    assert.equal(new Set(d.opens.map(item=>item.id)).size,count+1)
    assert.ok(d.opens.every(item=>!item.previous))
    assert.deepEqual(bound(d,thread),manager)
    await d.restart()
    assert.equal((await d.send(thread,'继续')).session,manager.id)
    independent(d)
  })
}

test('异步恢复中管家任期变化，连接完成后也不发送第一条消息',async t=>{
  const d=isolated(t)
  const thread=d.project()
  await d.send(thread,'初始绑定')
  const original=bound(d,thread)
  await d.restart()
  const gate=barrier()
  const open=d.rt.broker.open
  d.rt.broker.open=async (...args)=>{
    const session=open(...args)
    await gate.hold(args[4])
    return session
  }
  const {batch}=d.command('send',{thread,client:'alpha',text:'等待恢复'})
  await gate.reached
  try {
    const owner=d.store.thread(thread)
    d.store.saveThread({...owner,epoch:owner.epoch+1})
  } finally { gate.release() }
  const result=await d.rt.wait(batch)
  assert.equal(result.state,'blocked')
  assert.equal(result.notDispatched,true)
  assert.equal(d.calls.length,1)
  assert.deepEqual(d.store.session(thread,'manager','alpha'),original)
  assert.equal(bound(d,thread),undefined)
})

test('新段客户端误返旧会话编号，在第一条提示前停止且保留原绑定',async t=>{
  const d=isolated(t)
  const thread=d.project()
  await d.send(thread,'初始绑定')
  const original=bound(d,thread)
  const open=d.rt.broker.open
  d.rt.broker.open=(...args)=>({...open(...args),id:original.id})
  const result=await renew(d,thread)
  assert.equal(result.state,'blocked')
  assert.equal(result.notDispatched,true)
  assert.equal(d.calls.length,1)
  assert.deepEqual(bound(d,thread),original)
})

test('主动新开原生段后，同项目同一角色的旧绑定整条回滚也不能自动恢复',async t=>{
  const d=isolated(t)
  const thread=d.project()
  await d.send(thread,'第一段')
  const old=bound(d,thread)
  const fresh=await renew(d,thread)
  assert.equal(fresh.state,'done',fresh.error)
  assert.notEqual(fresh.session,old.id)
  await d.restart()
  d.store.bind(thread,'manager','alpha',old)
  const request={thread,client:'alpha',text:'仅允许在新段里发送'}
  assert.equal(d.rt.preview(request).mode,'renew')
  assert.throws(()=>d.command('send',request),/预览/)
  assert.equal(d.opens.length,2)
  assert.equal(d.calls.length,2)
  const next=await d.send(thread,request.text)
  assert.equal(next.state,'done',next.error)
  assert.equal(d.opens.at(-1).previous,undefined)
  assert.equal(new Set([old.id,fresh.session,next.session]).size,3)
  independent(d)
})

test('同端补收尾拒绝改接上一段管家，即使旧段的原始目录证明仍完整',async t=>{
  let first=true
  const d=isolated(t,call=>{
    if (call.step==='close' && first) {
      first=false
      throw new Error('模拟收尾中断')
    }
    return deliver(call)
  })
  const thread=d.project()
  await d.send(thread,'第一段')
  const old=bound(d,thread)
  assert.equal((await renew(d,thread)).state,'done')
  const args=await proposed(d,thread)
  d.command('approve',args)
  assert.equal((await d.rt.wait(args.batch)).state,'memory-pending')
  const publication=d.store.publication(args.batch)
  const current=bound(d,thread)
  const before=[d.opens.length,d.calls.length]
  await d.restart()
  d.store.bind(thread,'manager','alpha',old)
  assert.throws(()=>d.command('finish',args),/管家|会话/)
  assert.equal((await d.rt.wait(args.batch)).state,'memory-pending')
  assert.deepEqual([d.opens.length,d.calls.length],before)
  d.store.bind(thread,'manager','alpha',current)
  d.command('finish',args)
  const done=await d.rt.wait(args.batch)
  assert.equal(done.state,'done',done.error)
  assert.equal(done.reportSession,current.id)
  assert.deepEqual(d.store.publication(args.batch),publication)
  independent(d)
})
