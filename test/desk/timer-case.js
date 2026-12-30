import assert from 'node:assert/strict'
import {existsSync,readFileSync} from 'node:fs'
import {join} from 'node:path'
import {desk} from './fixtures.js'

const request='制作一页潮汐专注钟。请安排逻辑助手和设计助手，验证开始、暂停和休息。'
const script={path:'timer.js',text:`const toggle=document.querySelector('#toggle')
const display=document.querySelector('#time')
let seconds=1500, clock
function show(){
  display.textContent=String(Math.floor(seconds/60)).padStart(2,'0')+':'+String(seconds%60).padStart(2,'0')
}
function pause(){ clearInterval(clock); clock=null; toggle.textContent='开始' }
toggle.onclick=()=>{
  if(clock) return pause()
  toggle.textContent='暂停'
  clock=setInterval(()=>{if(seconds>0) seconds--; show(); if(!seconds) pause()},1000)
}
document.querySelector('#rest').onclick=()=>{pause(); seconds=300; show()}
`}
const style={path:'style.css',text:'body{font:18px system-ui;background:#153556;color:white;text-align:center}button{padding:12px;margin:8px}\n'}
const html={path:'index.html',text:'<!doctype html><html lang="zh"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>潮汐专注钟</title><link href="style.css" rel="stylesheet"></head><body><h1>潮汐专注钟</h1><h2 id="time">25:00</h2><button id="toggle">开始</button><button id="rest">休息</button><script src="timer.js"></script></body></html>\n'}
const steps=[{click:'开始',expect:'暂停'},{click:'暂停',expect:'开始'},{click:'休息',expect:'05:00'}]
const work=fields=>({action:'work',summary:'制作专注钟',...fields})
const design='建议用深海蓝背景'
const approve=data=>({verdict:'approve',revision:data.revision,summary:'已核对授权和三份候选'})

// Two manager strategies, same files, same tests, same separate approver.
// No native model, account data or network service is used by the actors.
export async function timerCase(t,{fast=true,native=false,fixture=desk}={}) {
  const integrate=()=>work({files:[html,style],tools:['browser'],browserSteps:steps,check:true,
    ...(fast?{onPass:'submit'}:{})})
  const d=fixture(t,({step,data})=>{
    if(step==='manager') return work({tasks:[
      {id:'logic',role:'开发',brief:'用 timer.js 实现计时',kind:'write',client:'beta',
        ...(fast?{returns:{files:['timer.js']}}:{})},
      {id:'design',role:'配色',brief:'建议一个背景色',kind:'read'}]})
    if(step==='read') return {summary:design,details:'仅存档的其他推导'}
    if(step==='write') return {summary:'完成倒计时',files:[script]}
    if(step==='decide'){
      if(data.toolResults) {
        assert.ok(!fast && data.toolResults[0].ok,'测试失败或多余的提交请求')
        return work({submit:true})
      }
      assert.equal(data.receipts.find(x=>x.id==='design').summary,design)
      assert.ok(!JSON.stringify(data).includes('仅存档的其他推导'))
      if(!fast)return {action:'inspect',files:['timer.js']}
      assert.deepEqual(data.receipts.find(x=>x.id==='logic').files,[script])
      return integrate()
    }
    if(step==='inspect'){
      assert.deepEqual(data.files,[script])
      return integrate()
    }
    if(step==='gate'){
      assert.equal(existsSync(join(d.path,script.path)),false)
      assert.deepEqual(data.operations[0].steps,steps)
      assert.equal(data.files.length,3)
      return approve(data)
    }
    if(step==='close'){
      if(fast){
        assert.equal(data.request,undefined)
        assert.equal(data.receipts[0].summary,undefined)
        assert.ok(!JSON.stringify(data).includes(script.text.slice(0,14)))
        assert.deepEqual(data.afterPass.operations[0].steps,steps)
        assert.ok(data.afterPass.operations[0].ok)
      }
      return {answer:'已写入并核验专注钟。',receipt:data.delivery.receipt}
    }
  },{archive:true})
  if(native)d.rt.Engine=undefined
  else d.rt.projectJobs.runner=async ({ws,steps:actual})=>{
    assert.equal(ws.read('timer.js'),script.text)
    assert.deepEqual(actual,steps)
    return {ok:true,hash:'fake-ok',exitCode:0,output:'离线模拟通过'}
  }
  const thread=d.project()
  d.command('permission',{thread,permission:'confirm',approvalMode:'ai',projectTools:true,collaborators:['beta']})
  const b=await d.send(thread,request)
  assert.equal(b.state,'done',b.error||b.aiApproval?.reason||b.state)
  assert.equal(b.verified.count,3)
  assert.equal(b.decision.method,'ai')
  assert.equal(b.proposal.checks.every(c=>!c.integrityOnly && c.ok),true)
  assert.equal(d.rt.archive.flush().available,true)
  for (const f of [script,style,html]) assert.equal(readFileSync(join(d.path,f.path),'utf8'),f.text)
  const manager=d.calls.filter(c=>c.id===b.session)
  assert.deepEqual(manager.map(c=>c.step),fast?['manager','decide','close']:['manager','decide','inspect','decide','close'])
  assert.equal(d.calls.length,fast?6:8)
  assert.equal(new Set(d.calls.map(c=>c.id)).size,4)
  const stats={manager:manager.length,helpers:d.calls.filter(c=>['read','write'].includes(c.step)).length,
    approval:d.calls.filter(c=>c.step==='gate').length,inputBytes:manager.reduce((s,c)=>s+Buffer.byteLength(c.input),0)}
  t.diagnostic(JSON.stringify(stats))
  return {d,b,stats}
}
