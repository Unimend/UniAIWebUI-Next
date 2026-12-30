// Exercise the actual extracted release with a throwaway profile. Never reuse
// a Windows user's settings or installed clients, even when run from a checkout.
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {spawn} from 'node:child_process'
import {createInterface} from 'node:readline'
import {join} from 'node:path'
import {existsSync,readFileSync,mkdirSync,realpathSync,mkdtempSync,readdirSync} from 'node:fs'
import {once} from 'node:events'
import {setTimeout as wait} from 'node:timers/promises'

assert.equal(process.platform,'win32')
assert.equal(process.env.GITHUB_ACTIONS,'true')
const root=realpathSync.native(mkdtempSync(join(process.env.RUNNER_TEMP,'uniai-desk-')))
const app=join(process.argv[2],'app')
const path=join(root,'我的 测试项目'),local=join(root,'用户','AppData','Local')
const account=join(local,'UniAIWebUI-Next')
for(const p of [account,path])mkdirSync(p,{recursive:true})
const url='http://127.0.0.1:4397',sys=process.env.SystemRoot
const env={SystemRoot:sys,WINDIR:sys,USERPROFILE:join(root,'用户'),LOCALAPPDATA:local,TEMP:root,TMP:root,
  UNIAI_DESKTOP:'1',PATH:join(sys,'System32')}
let host,stopped,headers,oldKey
async function launch(){
  host=spawn(process.execPath,['--disable-warning=ExperimentalWarning','src/windows/host.js'],
    {cwd:app,env,stdio:['pipe','pipe','inherit'],windowsHide:true})
  stopped=once(host,'exit')
  const line=createInterface({input:host.stdout})
  const [first]=await Promise.race([once(line,'line'),stopped.then(()=>{throw Error('Host exited before ready')}),
    wait(30000,0,{ref:false}).then(()=>{throw Error('Host timed out')})])
  if(!/^READY [0-9a-f]{64}$/.test(first))throw Error(first.startsWith('ERROR ')?first:'Invalid ready frame')
  const key=first.slice(6)
  assert.ok(key!==oldKey)
  if(oldKey)assert.equal((await fetch(url,{headers:{'x-uniai-window':oldKey}})).status,403)
  oldKey=key
  assert.equal((await fetch(url)).status,403)
  headers={'x-uniai-window':key}
  const html=await (await fetch(url,{headers})).text()
  const workspace=html.match(/name="uniai-workspace" content="([a-f0-9]{32})"/)?.[1]
  assert.ok(workspace)
  headers={...headers,'x-uniai-workspace':workspace,origin:url,'x-uniai-desk':'2','content-type':'application/json'}
  assert.equal((await fetch(url+'/api',{method:'POST',headers:{...headers,origin:'https://example.invalid'},body:'{}'})).status,400)
  const state=await api('state')
  assert.equal(state.clients.length,4)
  assert.equal(state.clients.filter(c=>c.available).map(c=>c.id).join(','),'local')
  assert.equal(state.executor.available,true)
  assert.equal(state.archive.available,true)
  assert.equal(existsSync(join(account,'components')),false)
  return state
}
async function shutdown(){
  host.stdin.write('quit\n')
  const [code]=await Promise.race([stopped,wait(7500,0,{ref:false}).then(()=>{throw Error('Host did not stop')})])
  assert.equal(code,0)
  host=undefined
}
async function api(op,p={}){
  const r=await fetch(url+'/api',{method:'POST',headers,body:JSON.stringify({op,...p}),signal:AbortSignal.timeout(12000)})
  const result=await r.json()
  if(!r.ok)throw Error(op+' '+result.error)
  return result.value
}
const command=body=>api('command',{body:{key:randomUUID(),...body}})
async function phase(thread,batch,target){
  for(let i=0;i<280;i++){
    const s=await api('state',{thread})
    const b=s.batches.find(b=>b.id===batch)
    if(b.state===target)return b
    if(b.terminal)throw Error('Expected '+target+', got '+b.state+' '+(b.error||''))
    await wait(120)
  }
  throw Error('Timed out waiting for '+target)
}
try{
  assert.deepEqual((await launch()).threads,[])
  console.log('PASS isolated boot, HTTP window credential, Origin checks, no client installation')
  const events=await fetch(url+'/events',{method:'POST',headers:{...headers,accept:'text/event-stream'},body:'{}'})
  assert.equal(events.status,200)
  const reader=events.body.getReader()
  assert.match(new TextDecoder().decode((await reader.read()).value),/data: \d+/)
  const {thread}=await command({op:'open',client:'local',path})
  assert.match(new TextDecoder().decode((await reader.read()).value),/data: \d+/)
  await reader.cancel()
  await assert.rejects(command({op:'open',client:'local',path:account}))
  await assert.rejects(command({op:'project-run',tool:'test',args:['unlisted'],thread}))
  console.log('PASS SSE cursor, Chinese project name, data directory and command restrictions')
  const send={key:randomUUID(),op:'send',client:'local',thread,text:'创建一个名为「松间」的网页'}
  const {batch}=await command(send)
  assert.equal((await command(send)).batch,batch)
  const ready=await phase(thread,batch,'approval')
  assert.deepEqual(readdirSync(path),[])
  const diff=await api('changes',{thread,batch,revision:ready.proposal.revision})
  assert.ok(diff[0].diff.includes('松间'))
  const approval={key:randomUUID(),op:'approve',thread,batch,revision:ready.proposal.revision}
  await command(approval)
  await phase(thread,batch,'done')
  await command(approval)
  const file=join(path,'index.html')
  assert.match(readFileSync(file,'utf8'),/<h1>松间<\/h1>/)
  const archive=await api('archive-location',{thread})
  assert.ok(archive.path.startsWith(join(account,'UniAI-Data','projects')) && existsSync(archive.path))
  console.log('PASS manager, helpers, diff, approval, write, duplicate commands, readable archive')
  await shutdown()
  const restored=await launch()
  assert.equal(restored.threads.length,1)
  assert.equal((await command({op:'open',path,client:'local'})).thread,thread)
  assert.ok((await api('state',{thread})).memory.length)
  const next=await command({op:'send',thread,client:'local',text:'把标题改为「山泉」，请独立审查'})
  const nextReady=await phase(thread,next.batch,'approval')
  await command({op:'approve',...next,revision:nextReady.proposal.revision})
  await phase(thread,next.batch,'done')
  assert.match(readFileSync(file,'utf8'),/<h1>山泉<\/h1>/)
  const third=await command({op:'send',thread,client:'local',text:'把标题改为「不要写入」'})
  const hold=await phase(thread,third.batch,'approval')
  await command({op:'reject',thread,batch:third.batch,revision:hold.proposal.revision})
  await phase(thread,third.batch,'rejected')
  assert.match(readFileSync(file,'utf8'),/<h1>山泉<\/h1>/)
  assert.ok((await command({op:'practice',client:'local'})).thread)
  await shutdown()
  console.log('PASS restart, same manager, changed title, rejected revision, practice folder, clean exit')
}finally{
  if(host && host.exitCode===null)host.stdin.end()
}
