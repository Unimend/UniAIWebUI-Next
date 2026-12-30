// Run from the freshly extracted build only. Do not import any source
// modules from the development directory or use a live Runtime socket.
import assert from 'node:assert/strict'
import {once} from 'node:events'
import {createServer} from 'node:net'
import {randomUUID} from 'node:crypto'
import {spawn,spawnSync} from 'node:child_process'
import {join,dirname} from 'node:path'
import {readFileSync,readdirSync,existsSync,statSync} from 'node:fs'
import {setTimeout as delay} from 'node:timers/promises'

const cwd=process.cwd()
const data=join(dirname(cwd),'UniAI-Data')
const components=join(dirname(cwd),'UniAI-Runtime')
assert.match(cwd,/^\/private\/tmp\/uniai-pack-[a-zA-Z0-9]+\/expanded\/UniAIWebUI-Next$/)
const base=dirname(dirname(cwd))
const env=process.env
assert.equal(env.PATH,'/usr/bin:/bin')
assert.equal(env.HOME,join(base,'home'))
assert.deepEqual(readdirSync(env.HOME),[])
assert.ok(!Object.keys(env).some(k=>/KEY|TOKEN|AUTH|CLIENT|NODE_OPTIONS|CODEX|GEMINI|OPENAI|GROK|UNIAI/.test(k)))
assert.ok(!existsSync(data) && !existsSync(join(cwd,'vendor')) && !existsSync(join(cwd,'.local')) && !existsSync(join(data,'projects')))
// Exercise the installed import graph, stopping at argument validation.
// No network request, installation, credential or model is needed.
const setup=spawnSync(process.execPath,['scripts/setup-grok.js','--invalid'],
  {cwd,env,encoding:'utf8',timeout:5000})
assert.equal(setup.status,1)
assert.match(setup.stderr,/Error: 安装仅接受固定的官方版本/)
assert.ok(!existsSync(join(cwd,'.local')))
const reserved=createServer()
reserved.listen(0,'127.0.0.1')
await once(reserved,'listening')
const {port}=reserved.address()
assert.ok(port>5000)
const neutral={...env,UNIAI_PORT:String(port)}
const origin='http://127.0.0.1:'+port
const collision=spawnSync(process.execPath,['src/web.js'],{cwd,env:neutral,encoding:'utf8',timeout:5000})
assert.equal(collision.status,1)
assert.match(collision.stderr,/端口.*已占用/)
assert.ok(!existsSync(join(data,'database/service.sock')) && !existsSync(join(data,'database/desk.sqlite')))
await new Promise(resolve=>reserved.close(resolve))

const children=[]
async function start(file,ready) {
  const proc=spawn(process.execPath,['src/'+file],{cwd,env:neutral,stdio:['ignore','pipe','pipe']})
  children.push(proc)
  let log=''
  await new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>reject(new Error(file+' 未就绪')),8000)
    const fail=e=>{clearTimeout(timer);reject(e)}
    proc.once('error',fail)
    proc.once('exit',()=>fail(new Error(file+' 已结束 '+log)))
    proc.stderr.on('data',chunk=>{log+=chunk})
    proc.stdout.on('data',chunk=>{log+=chunk;if (log.includes(ready)) {clearTimeout(timer);resolve()}})
  })
}
async function stop(proc) {
  if (proc.exitCode!=null || proc.signalCode) return
  const exited=once(proc,'exit')
  proc.kill('SIGTERM')
  await exited
}
let workspace
async function api(op,fields={}) {
  const response=await fetch(origin+'/api',{method:'POST',headers:{origin,'x-uniai-desk':'2','x-uniai-workspace':workspace,'content-type':'application/json'},
    body:JSON.stringify({op,...fields}),signal:AbortSignal.timeout(10000)})
  const result=await response.json()
  assert.equal(response.status,200,result.error)
  return result.value
}
const command=(op,fields={})=>api('command',{body:{op,key:randomUUID(),...fields}})
async function waitFor(thread,batch,state) {
  for (let i=0;i<200;i++) {
    const b=(await api('state',{thread})).batches.find(b=>b.id===batch)
    if (b?.state===state) return b
    if (b?.terminal) assert.fail('任务意外结束 '+b.state+' '+b.error)
    await delay(100)
  }
  assert.fail('等待本机任务超时')
}
try {
  await start('daemon.js','service.sock')
  await start('web.js',origin)
  const page=await fetch(origin+'/')
  assert.equal(page.status,200)
  const html=await page.text()
  assert.match(html,/访达档案/)
  assert.match(html,/订阅登录/)
  workspace=html.match(/name="uniai-workspace" content="([a-f0-9]{32})"/)?.[1]
  assert.ok(workspace)
  for (const asset of ['/desk.js','/archive-ui.js','/memory-ui.js','/handoff-ui.js']) assert.equal((await fetch(origin+asset)).status,200)
  const ui=await fetch(origin+'/subscriptions.js')
  assert.equal(ui.status,200)
  const loginUI=await ui.text()
  assert.match(loginUI,/查余量/)
  assert.match(loginUI,/复用现有登录/)
  for (const route of ['/night','/proof','/runs']) assert.equal((await fetch(origin+route)).status,404)
  const s=await api('state')
  assert.deepEqual(s.threads,[])
  assert.deepEqual(s.clients.filter(c=>c.canReuse).map(c=>c.id),['codex'])
  assert.equal(s.clients.find(c=>c.id==='codex').temporary,false)
  assert.ok(!s.hasNight && !s.hasReplay && s.archive.available)
  assert.deepEqual(s.clients.filter(c=>c.available).map(c=>c.id),['local'])
  assert.deepEqual(s.clients.filter(c=>c.phase==='signedOut'&&!c.canResume).map(c=>c.id).sort(),
    ['codex','gemini','grok'])
  assert.ok(!existsSync(join(cwd,'.local')) && !existsSync(join(components,'grok')))
  for (const name of ['accounts','sessions','projects','database']) assert.ok(existsSync(join(data,name)))
  assert.equal(s.executor.version,'0.180.0-alpha.5.1')
  const {thread}=await command('practice',{client:'local'})
  const project=(await api('state',{thread})).threads[0]
  assert.equal(dirname(project.path),join(data,'practice'))
  const file=join(project.path,'index.html')
  const title='独立包检查'
  const sent=await command('send',{thread,client:'local',text:'创建一个名为「'+title+'」的网页'})
  const pending=await waitFor(thread,sent.batch,'approval')
  assert.ok(!existsSync(file))
  assert.equal(pending.reviews.at(-1).verdict,'pass')
  assert.equal(pending.proposal.checks[0].via,'Codex · command/exec')
  const request={thread,batch:sent.batch,revision:pending.proposal.revision,key:randomUUID()}
  await command('approve',request)
  const done=await waitFor(thread,sent.batch,'done')
  assert.equal(done.verified.revision,request.revision)
  assert.ok(readFileSync(file,'utf8').includes('<h1>'+title+'</h1>'))
  const inode=statSync(file).ino
  assert.equal((await command('approve',request)).replay,true)
  assert.equal(statSync(file).ino,inode)
  assert.deepEqual(readdirSync(project.path),['index.html'])
  const {path}=await api('archive-location',{thread})
  assert.equal(dirname(path),join(data,'projects'))
  assert.match(readFileSync(join(path,'项目记忆.txt'),'utf8'),/独立包检查/)
  const docs=readdirSync(path,{recursive:true}).filter(f=>f.endsWith('.txt'))
  assert.equal(docs.length,5)
  assert.ok(!docs.some(f=>readFileSync(join(path,f),'utf8').includes('<h1>')))
  const pendingText=await command('send',{thread,client:'local',text:'写入 notes.txt 内容为 这条候选必须拒绝。'})
  const attempt=await waitFor(thread,pendingText.batch,'approval')
  const target={thread,batch:pendingText.batch,revision:attempt.proposal.revision}
  const [candidate]=await api('changes',target)
  assert.equal(candidate.name,'notes.txt')
  assert.equal(candidate.text,'这条候选必须拒绝。\n')
  assert.match(candidate.diff,/\+这条候选必须拒绝。/)
  assert.equal((await api('archive-location',{thread,batch:target.batch})).delivery,undefined)
  await command('reject',target)
  await waitFor(thread,pendingText.batch,'rejected')
  assert.equal((await api('archive-location',{thread,batch:target.batch})).delivery,undefined)
  assert.deepEqual(readdirSync(project.path),['index.html'])
  assert.equal(statSync(file).ino,inode)
  assert.equal((await api('memory',{thread})).version,1)
  const latest=readdirSync(path,{recursive:true}).filter(f=>f.endsWith('.txt'))
  assert.ok(latest.some(f=>readFileSync(join(path,f),'utf8').includes('用户拒绝，工程未写入')))
  assert.ok(!existsSync(join(env.HOME,'.codex')) && !existsSync(join(env.HOME,'.gemini')))
  assert.ok(!existsSync(join(cwd,'.local')) && !existsSync(join(cwd,'UniAI 档案')))
  console.log(JSON.stringify({cli:s.executor.version,missingHistory:true,blockedPort:true,
    incomingProjects:s.threads.length,approved:1,duplicateBlocked:true,archiveFiles:docs.length,
    exactLiteral:true,rejected:1,afterReject:latest.length,provider:'local',signedOut:3,installerGuard:true}))
} finally {
  for (const proc of children.reverse()) await stop(proc)
}
