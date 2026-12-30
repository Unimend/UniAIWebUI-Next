import {test} from 'node:test'
import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {createServer} from 'node:net'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {mkdirSync,mkdtempSync,realpathSync,rmSync,writeFileSync,readdirSync,lstatSync} from 'node:fs'
import {WindowsExecutor,portableDiff} from '../../src/windows/executor.js'
import {windowsPart} from '../../src/executor/files.js'
import {ensureComponent,component,verifiedComponent} from '../../src/windows/components.js'
import {manualReason} from '../../src/executor/approval-proof.js'
import {delivery} from '../../src/desk/delivery.js'
import {handleOutputs} from '../../src/desk/outputs.js'
import {nativeSpec} from '../../src/windows/native.js'
import {Ledger} from '../../src/desk/ledger.js'
import {chooseProject} from '../../src/executor/files.js'
import {Workspace,DIR_HASH} from '../../src/executor/workspace.js'
import {recordDraft,recordSubmission} from '../../src/executor/manager-proof.js'
import {authorize,publish} from '../../src/executor/publish.js'
import {previewProject,previewFile} from '../../src/executor/project-preview.js'
import {promptFor} from '../../src/desk/context.js'
import {Runtime} from '../../src/desk/runtime.js'
import {createNativeRoot,bindNativeRoot,resumeNativeRoot} from '../../src/providers/native-isolation.js'
import {DESK,LOCAL,ROOT,sha} from '../../src/common.js'

function temp(t){
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'uniai-portable-')))
  t.after(()=>rmSync(dir,{force:true,recursive:true}))
  return dir
}

test('Windows filenames preserve Unicode but reject device aliases, alternate streams and trailing dots',()=>{
  for(const name of ['con.txt','PRN','Aux','nul','COM1','LPT9.out','a/b','x\\y','LPT².txt','x:stream','file.','a ','*.js','con .log'])
    assert.equal(windowsPart(name),false,name)
  for(const name of ['项目资料','Résumé','我的 项目.md','config.json','console.js','name[1].txt'])
    assert.equal(windowsPart(name),true,name)
})
test('portable diff shows additions, deletions, CRLF and end-of-file changes',()=>{
  assert.match(portableDiff('a.txt',null,'一\r\n'),/--- \/dev\/null\n\+\+\+ b\/a.txt\n@@ -0,0 \+1,1 @@\n\+一\r\n/)
  assert.match(portableDiff('a.txt','a\n','a'),/-a\n\+a\n\\ No newline/)
  assert.match(portableDiff('a.txt','a\n',null),/-a\n$/)
  assert.equal(portableDiff('a.txt',null,''),'新建空文件')
  const diff=portableDiff('b.txt','ab\n'.repeat(500)+'old\n','ab\n'.repeat(500)+'new\n')
  assert.ok(diff.includes('-old\n+new') && diff.length<150)
})
test('Windows candidate engine parses text in a private copy and never executes source',async t=>{
  const root=temp(t),folder=join(root,'项目 1')
  mkdirSync(folder)
  const engine=new WindowsExecutor(root)
  const example='throw new Error("This must not run")\n'
  engine.materialize(folder,'nested/file.js',example)
  assert.match(engine.checkSyntax(folder,'nested/file.js'),/JavaScript/)
  engine.materialize(folder,'bad.js','const 3broken = 5')
  assert.throws(()=>engine.checkSyntax(folder,'bad.js'),e=>e.invalidContent===true)
  engine.materialize(folder,'bad.json','{"x":]')
  assert.throws(()=>engine.checkSyntax(folder,'bad.json'),e=>e.invalidContent===true)
  assert.throws(()=>engine.materialize(folder,'nested/file.js','another'))
  assert.throws(()=>engine.materialize(folder,'../jump','x'))
  assert.throws(()=>engine.materialize(root,'jump','x'))
  assert.equal(engine.readRevision(folder,[{name:'nested/file.js'}]).get('nested/file.js'),example)
})
test('restoring a missing or replaced desktop client never starts a download or trusts its filename',async t=>{
  const folder=temp(t)
  await assert.rejects(ensureComponent(folder,'codex'),/尚未安装/)
  assert.deepEqual(readdirSync(folder),[])
  writeFileSync(component(folder,'codex'),'invalid executable')
  await assert.rejects(ensureComponent(folder,'codex'),/校验失败/)
  assert.throws(()=>verifiedComponent(folder,'codex'),/重新校验/)
  assert.throws(()=>component(folder,'../anything'))
})
test('op mkdir creates a nested empty directory through proposal, approval, publish, delivery and outputs',async t=>{
  const root=temp(t)
  const dbRoot=join(root,'runtime')
  const practice=join(root,'practice')
  const proj=join(practice,'练习-a1b2c3d4')
  mkdirSync(proj,{recursive:true})
  writeFileSync(join(proj,'existing.txt'),'hello\n')
  mkdirSync(join(proj,'already-dir'))

  const store=new Ledger(dbRoot)
  try {
  const thread={
    id:'thread-mkdir',title:'练习-a1b2c3d4',...chooseProject(proj,practice),
    client:'local',manager:'mgr-1',epoch:1,permission:'confirm',
    collaborators:[],memory:[],created:Date.now(),updated:Date.now()
  }
  store.saveThread(thread)
  const b={
    id:'batch-mkdir',thread:thread.id,folder:thread.folder,manager:thread.manager,
    epoch:thread.epoch,client:'local',session:'sess-mkdir',allowed:['local'],
    strategy:'manager',created:Date.now(),state:'working',
    sources:[],tasks:[],notes:[],reviews:[],reviewRequired:false
  }
  store.save(b,'started',{})
  store.exec(
    "INSERT INTO sessions(thread,actor,client,doc) VALUES(?,?,?,?)",
    thread.id,'manager','local',JSON.stringify({id:b.session,cursor:1})
  )
  const action={action:'work',summary:'新建空目录',files:[{path:'new-dir/sub-empty',op:'mkdir'}],check:true,submit:true}
  const output=JSON.stringify(action)
  const call=store.exec(
    "INSERT INTO original(thread,batch,actor,kind,created,input,output,meta) VALUES(?,?,?,?,?,?,?,?)",
    thread.id,b.id,'manager','turn',Date.now(),'新建空目录 new-dir/sub-empty',output,
    JSON.stringify({done:true,state:'done',session:b.session,client:'local',stage:'manager'})
  ).lastInsertRowid
  const callId=Number(call)
  store.exec(
    "INSERT INTO sessions(thread,actor,client,doc) VALUES(?,?,?,?) ON CONFLICT(thread,actor,client) DO UPDATE SET doc=excluded.doc",
    thread.id,'manager','local',JSON.stringify({id:b.session,cursor:callId})
  )
  store.save(b,'receipt',{actor:'manager',id:callId,sourceHash:sha(output)})

  const ws=new Workspace(dbRoot,thread,b,WindowsExecutor)
  const task={id:'manager',kind:'write',client:'local',session:b.session,attempt:1,outputs:[]}
  ws.apply(task,action.files)
  b.author=task
  recordDraft(store,b,callId)

  const frozen=await ws.freeze(undefined,true)
  assert.equal(frozen.files.length,1)
  assert.equal(frozen.files[0].kind,'dir')
  assert.equal(frozen.files[0].name,'new-dir/sub-empty')
  assert.equal(frozen.files[0].hash,DIR_HASH)
  assert.equal(frozen.files[0].bytes,0)
  assert.equal(frozen.checks[0].ok,true)
  assert.equal(ws.diff(frozen.files[0]),'新建空目录 · new-dir/sub-empty')
  assert.match(manualReason(b,thread),/人工审批/)
  assert.equal(manualReason({...b,approvalMode:'ai',client:'alpha'},{...thread,approvalMode:'ai',permission:'confirm'}),'')
  assert.equal(
    manualReason(
      {...b,approvalMode:'ai',client:'alpha',proposal:{...b.proposal,files:[{name:'auth/sub',kind:'dir',before:null,hash:DIR_HASH,bytes:0}]}},
      {...thread,approvalMode:'ai',permission:'confirm'}
    ),
    '涉及配置、程序入口或超出自动审批范围的文件'
  )

  recordSubmission(store,b,callId,null)
  b.state='approval'
  store.save(b,'approval',{})
  store.lock(()=>authorize(store,b,thread,b.proposal.revision,'cmd-mkdir-1'))
  const pub=publish(store,b.id)
  assert.equal(pub.state,'closing')
  assert.equal(pub.verified.revision,b.proposal.revision)

  const createdPath=join(proj,'new-dir','sub-empty')
  assert.ok(lstatSync(createdPath).isDirectory())
  assert.deepEqual(readdirSync(createdPath),[])

  const receipt=delivery(store,thread,store.batch(b.id))
  assert.equal(receipt.status,'written_and_verified')
  assert.equal(receipt.changes[0].action,'mkdir')
  assert.equal(receipt.changes[0].sha256,null)

  const out=await handleOutputs(store,{op:'outputs',thread:thread.id})
  assert.equal(out.items.length,1)
  assert.equal(out.items[0].action,'mkdir')
  assert.equal(out.items[0].name,'new-dir/sub-empty')
  await assert.rejects(
    ()=>handleOutputs(store,{op:'output-text',thread:thread.id,batch:b.id,revision:pub.verified.revision,name:'new-dir/sub-empty'}),
    /没有可导出的正文/
  )

  // Validation edge cases via Workspace directly
  const wsEdge=new Workspace(root,{...chooseProject(proj,practice),permission:'confirm'},{id:'edge',sources:[],tasks:[]},WindowsExecutor)
  const mkTask=()=>({id:'manager',kind:'write',attempt:1,outputs:[]})
  assert.throws(()=>wsEdge.apply(mkTask(),[{path:'existing.txt',op:'mkdir'}]),/同名文件已存在/)
  assert.throws(()=>wsEdge.apply(mkTask(),[{path:'already-dir',op:'mkdir'}]),/没有产生可提交的变化/)
  assert.throws(()=>wsEdge.apply(mkTask(),[{path:'.hidden',op:'mkdir'}]),/仅支持工程内普通文本文件/)
  assert.throws(()=>wsEdge.apply(mkTask(),[{path:'bad',op:'mkdir',text:''}]),/新建目录提案无效/)
  } finally { store.close() }
})
test('Windows nativeSpec forces file token storage for gemini and clears PATH only on login',()=>{
  const base='C:\\temp\\uniai-spec'
  const sys32=join(process.env.SystemRoot,'System32')
  const profile=client=>({client,xdg:join(base,'xdg'),tmp:join(base,'tmp')})

  for(const action of ['login','check','connect']){
    const env={HOME:join(base,'home'),CFFIXED_USER_HOME:'x'}
    try{nativeSpec(profile('gemini'),env,join(base,'work'),[],action)}catch{}
    assert.equal(env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE,'1','gemini '+action)
    assert.equal(env.PATH,action==='login'?'':sys32,'gemini '+action+' PATH')
    assert.equal(env.CFFIXED_USER_HOME,undefined)
  }
  for(const client of ['codex','grok']){
    const env={HOME:join(base,'home')}
    try{nativeSpec(profile(client),env,join(base,'work'),[],'login')}catch{}
    assert.equal(env.PATH,sys32,client+' PATH')
    assert.equal(env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE,undefined,client+' token storage')
  }
})
test('workspace collapses redundant parent mkdir in same batch and across steps while keeping collision checks',t=>{
  const root=temp(t),practice=join(root,'practice'),proj=join(practice,'练习-c0ffee01')
  mkdirSync(proj,{recursive:true})
  const project={...chooseProject(proj,practice),permission:'confirm'}
  const batch={id:'collapse-1',sources:[],tasks:[]}
  const ws=new Workspace(root,project,batch,WindowsExecutor)
  const task={id:'manager',kind:'write',attempt:1,outputs:[]}

  // Same batch: mkdir web-demo + write web-demo/index.html collapses cleanly to web-demo/index.html
  ws.apply(task,[{path:'web-demo',op:'mkdir'},{path:'web-demo/index.html',text:'<h1>Hi</h1>'}])
  assert.equal(task.outputs.length,1)
  assert.equal(task.outputs[0].name,'web-demo/index.html')
  assert.equal(task.outputs[0].kind,undefined)

  // Multi-step: mkdir sub-only first, then write sub-only/page.html drops old dir output and absent source
  const stepTask={id:'manager',kind:'write',attempt:2,outputs:[]}
  const batch2={id:'collapse-2',sources:[],tasks:[]}
  const ws2=new Workspace(root,project,batch2,WindowsExecutor)
  ws2.apply(stepTask,[{path:'sub-only',op:'mkdir'}])
  assert.equal(stepTask.outputs[0].kind,'dir')
  assert.ok(batch2.sources.some(s=>s.name==='sub-only' && s.hash===null))
  ws2.apply(stepTask,[{path:'sub-only/page.html',text:'<h1>Page</h1>'}])
  assert.equal(stepTask.outputs.length,1)
  assert.equal(stepTask.outputs[0].name,'sub-only/page.html')
  assert.equal(batch2.sources.some(s=>s.name==='sub-only'),false)

  // Exact same-path collision (mkdir + file on same name) must still be rejected
  assert.throws(
    ()=>ws2.apply({id:'manager',kind:'write',attempt:3,outputs:[]},[{path:'clash',op:'mkdir'},{path:'clash',text:'x'}]),
    /同一批次存在同名、大小写冲突或嵌套文件/
  )
})
test('previewProject discovers a depth-1 subdirectory index.html when root has none and prefers root when present',async t=>{
  const root=temp(t),sub=join(root,'web-demo')
  mkdirSync(sub)
  writeFileSync(join(sub,'index.html'),'<h1>Demo</h1>')
  const first=await previewProject(root,{built:false,keepPreview:false})
  assert.match(first.output,/web-demo\/index\.html/)

  writeFileSync(join(root,'index.html'),'<h1>Root</h1>')
  const second=await previewProject(root,{built:false,keepPreview:false})
  assert.match(second.output,/^index\.html ·/)
})
test('native-isolation allows Windows test roots under os.tmpdir and rejects app/data locations',t=>{
  const root=temp(t)
  const scope={zone:'test',root,project:'p1',role:'manager',client:'gemini'}
  const handle=createNativeRoot(scope)
  const proof=bindNativeRoot(handle,'sess-1')
  const resumed=resumeNativeRoot(scope,{id:'sess-1',nativeProof:proof})
  assert.deepEqual(resumed,handle)

  for(const bad of [ROOT,LOCAL,DESK,'C:\\Windows\\Temp\\uniai-bad']){
    assert.throws(()=>createNativeRoot({...scope,root:bad}),/无法确认独立客户端目录/)
  }
})
test('previewFile serves a subdirectory HTML file at a PageView-compatible preview URL',async t=>{
  const root=temp(t),sub=join(root,'web-demo')
  mkdirSync(sub)
  const html='<!doctype html><html><body><h1>Clock</h1><button>Start</button></body></html>'
  writeFileSync(join(sub,'clock.html'),html)
  const res=await previewFile(root,'web-demo/clock.html',{keepPreview:true})
  try{
    assert.match(res.preview.url,/^http:\/\/127\.0\.0\.1:[1-9][0-9]{3,4}\/\?preview=[0-9a-f]{32}$/)
    const resp=await fetch(res.preview.url)
    assert.equal(resp.status,200)
    assert.equal(await resp.text(),html)
  }finally{await res.preview.close()}
})
test('promptFor compact mode shrinks resumed manager prompts while preserving data',()=>{
  const data={request:'改个颜色',listing:[{name:'index.html',folder:false}],permission:'confirm'}
  const full=promptFor('manager',data)
  const compact=promptFor('manager',data,{compact:true})
  assert.ok(full.length>2500,'full length '+full.length)
  assert.ok(compact.length<500,'compact length '+compact.length)
  assert.ok(compact.includes(JSON.stringify(data)))
})
test('renew-session command marks a thread for a fresh session on next send',async t=>{
  const root=temp(t),practice=join(root,'practice'),dbRoot=join(root,'runtime')
  const rt=new Runtime({root:dbRoot,practice,archive:false})
  try{
    const {thread}=rt.command({key:'cmd-open-renew-1',op:'practice',client:'local'})
    assert.equal(Boolean(rt.store.thread(thread).needsRenew),false)
    rt.command({key:'cmd-renew-session-1',op:'renew-session',thread})
    assert.equal(rt.store.thread(thread).needsRenew,true)
  }finally{await rt.close()}
})
test('windows host falls back to an ephemeral port when 4397 is busy',async t=>{
  const local=temp(t)
  mkdirSync(join(local,'UniAIWebUI-Next'))
  const blocker=createServer()
  let holding=false
  await new Promise((resolve,reject)=>{
    blocker.once('error',e=>{if(e.code==='EADDRINUSE')resolve();else reject(e)})
    blocker.listen({host:'127.0.0.1',port:4397,exclusive:true},()=>{holding=true;resolve()})
  })
  t.after(()=>holding?new Promise(r=>blocker.close(()=>r())):undefined)

  const env={LOCALAPPDATA:local,UNIAI_DESKTOP:'1',PATH:join(process.env.SystemRoot,'System32')}
  for(const key of ['SystemRoot','WINDIR','TEMP','TMP','USERPROFILE','APPDATA','ProgramData','SystemDrive','ProgramFiles','ProgramFiles(x86)','CommonProgramFiles','COMPUTERNAME','USERNAME','USERDOMAIN']){
    if(process.env[key])env[key]=process.env[key]
  }
  const child=spawn(process.execPath,['--disable-warning=ExperimentalWarning',join(ROOT,'src/windows/host.js')],{
    cwd:ROOT,env,windowsHide:true,stdio:['pipe','pipe','pipe']
  })
  let out='',err=''
  child.stderr.setEncoding('utf8')
  child.stderr.on('data',c=>{err+=c})
  const readyLine=await new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>reject(new Error('host startup timed out: '+out+' '+err)),15000)
    child.stdout.setEncoding('utf8')
    child.stdout.on('data',chunk=>{
      out+=chunk
      const m=/^(READY [0-9a-f]{64}(?: \d+)?|ERROR .*)$/m.exec(out)
      if(m){clearTimeout(timer);resolve(m[1])}
    })
    child.once('exit',code=>{clearTimeout(timer);reject(new Error('host exited early ('+code+'): '+out+' '+err))})
  })
  try{
    assert.match(readyLine,/^READY [0-9a-f]{64} \d+$/,readyLine)
    const [,token,portStr]=readyLine.split(' ')
    const port=Number(portStr)
    assert.ok(port!==4397 && port>1024 && port<=65535,'unexpected fallback port '+port)
    const resp=await fetch('http://127.0.0.1:'+port+'/',{headers:{'x-uniai-window':token}})
    assert.equal(resp.status,200)
  }finally{
    await new Promise(resolve=>{
      const killTimer=setTimeout(()=>{child.kill();resolve()},5000)
      child.once('exit',()=>{clearTimeout(killTimer);resolve()})
      if(child.stdin.writable)child.stdin.write('quit\n')
      else child.kill()
    })
  }
})
