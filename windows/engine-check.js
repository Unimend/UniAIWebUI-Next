import {execFileSync} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {dirname,join} from 'node:path'
import {copyFileSync,cpSync,appendFileSync,mkdirSync,mkdtempSync,realpathSync,existsSync,readdirSync,writeFileSync,readFileSync} from 'node:fs'
import {pathToFileURL} from 'node:url'
import assert from 'node:assert/strict'
import {release} from 'node:os'

assert.equal(process.platform,'win32')
assert.equal(process.env.GITHUB_ACTIONS,'true')
const local=realpathSync.native(mkdtempSync(join(process.env.RUNNER_TEMP,'win-eng-')))
process.env.LOCALAPPDATA=local
const project=join(local,'测试 工程')
mkdirSync(project)
mkdirSync(join(local,'UniAIWebUI-Next'))
const load=name=>import(pathToFileURL(join(process.argv[2],'app','src',name+'.js')))
const {prepareInstallation}=await load('installation')
prepareInstallation()
const {chooseProject}=await load('executor/files')
const {scratch}=await load('executor/project-snapshot')
const {prepareTools,captured,selectBackend,probeCodex}=await load('windows/process')
const {install}=await load('windows/native')
const signal=AbortSignal.timeout(480000)
const primary=chooseProject(project)
console.log('Windows version',release())
const task=scratch(primary)
try{
  const tools=prepareTools(task.base)
  writeFileSync(join(task.work,'package.json'),JSON.stringify({name:'test',version:'1.0.0',scripts:{test:'node test.js'}}))
  writeFileSync(join(task.work,'test.js'),"require('node:fs').writeFileSync('result.txt','TaskOK'); console.log('npm task done')")
  const options=await selectBackend(task.base,'node',[join(tools,'npm','bin','npm-cli.js'),'--offline','--ignore-scripts','run','test'],{},signal)
  const version=await captured({...options,args:['node','--version']},signal)
  console.log('Windows node',version.exitCode,version.stdout.slice(0,130),version.stderr.slice(0,350))
  const result=await captured(options,signal)
  console.log('Windows npm',result.exitCode,result.stdout.slice(0,300),result.stderr.slice(0,600))
  assert.ok(result.ok)
  assert.equal(readFileSync(join(task.work,'result.txt'),'utf8'),'TaskOK')
  console.log('PASS AppContainer runs Node and npm in the task tree')
}finally{task.drop()}
await projects()
const errors=[]
for(const check of [iteration,csharp,...(process.argv[3]?[()=>example(process.argv[3])]:[])]){
  try{await check()}catch(e){console.log('Check failed:',check.name,e.message?.slice(0,500));errors.push(e)}
}
if(errors.length)throw errors[0]
const probe=scratch(primary)
try{
  await install('codex',{download:true,signal})
  prepareTools(probe.base,{npm:false})
  const result=await probeCodex(probe.base,signal)
  console.log('Codex MXC check',result.ok,result.exitCode,result.stdout?.slice(0,240),result.stderr?.slice(0,550))
  if(!result.ok)assert.match(result.stderr,/mxc|psec|not available|not supported|process.?container/i)
  console.log('PASS Codex MXC capability check')
}finally{probe.drop()}

async function projects(){
  const {runProjectTool,closeProjectTools}=await load('executor/project-tools')
  const put=(file,data)=>writeFileSync(join(project,file),typeof data==='string'?data:JSON.stringify(data))
  const run=(tool,params={})=>runProjectTool({project:primary,signal,tool,...params})
  const ok=async(tool,p)=>{
    const result=await run(tool,p)
    if(!result.ok)console.log(tool,result.output.slice(0,1300))
    assert.equal(result.ok,true,tool)
    console.log('PASS Windows',tool,result.ms,'ms')
    return result
  }
  const pkg={name:'web-demo',version:'1.0.0',dependencies:{example:'file:./pkg'},scripts:{
    postinstall:'exit 11',pretest:'exit 12',posttest:'exit 13',test:'node test.js',build:'node build.js'
  }}
  try{
    mkdirSync(join(project,'pkg'))
    put('pkg/package.json',{name:'example',version:'1.0.0',main:'index.js',scripts:{postinstall:'exit 14'}})
    put('pkg/index.js','module.exports="Hello";')
    put('package.json',pkg)
    put('package-lock.json',{name:pkg.name,version:pkg.version,lockfileVersion:3,
      packages:{'':{name:pkg.name,version:pkg.version,dependencies:pkg.dependencies},
        'node_modules/example':{version:'1.0.0',resolved:'file:pkg'}}})
    put('test.js','process.exitCode=7')
    put('build.js','const fs=require("fs");fs.mkdirSync("dist");fs.writeFileSync("dist/index.html","<h1>"+require("example")+"</h1>")')
    await ok('install')
    const failed=await run('test')
    assert.equal(failed.ok,false)
    assert.equal(failed.exitCode,7)
    put('test.js','const fs=require("node:fs");require("node:assert/strict").equal(require("example"),"Hello");fs.writeFileSync("temporary.txt","copy only")')
    const good=await ok('test')
    assert.match(good.output,/隔离安装缓存/)
    await ok('build')
    const page=await ok('preview',{keepPreview:true})
    try{
      assert.equal(await (await fetch(page.preview.url)).text(),'<h1>Hello</h1>')
      assert.equal((await fetch(new URL('/',page.preview.url))).status,404)
    }finally{await page.preview.close()}
    for(const name of ['node_modules','temporary.txt','dist'])assert.equal(existsSync(join(project,name)),false)
    console.log('PASS failed test, repair, build and protected preview without source changes')
    await closeProjectTools()
    await vite(put,ok)
    await render(ok)
    const git=(...args)=>execFileSync('git',args,{cwd:project,stdio:'pipe'})
    git('init','--quiet')
    git('add','build.js','test.js')
    git('-c','user.name=Windows CI','-c','user.email=test@example.invalid','commit','-qm','sample')
    put('build.js','console.log(15)')
    git('add','build.js')
    put('test.js','console.log(42)')
    const status=await ok('git-status')
    assert.match(status.output,/M test\.js/)
    assert.match(status.output,/M  build\.js/)
    const diff=await ok('git-diff')
    assert.match(diff.output,/暂存区 .*build\.js/)
    assert.match(diff.output,/工作区 .*test\.js/)
    const controller=new AbortController()
    put('test.js','setInterval(()=>{},500)')
    const task=run('test',{signal:controller.signal})
    const timer=setTimeout(()=>controller.abort(),3500)
    try{await assert.rejects(task,e=>e.name==='AbortError')}finally{clearTimeout(timer)}
    console.log('PASS cancellation returned')
  }finally{await closeProjectTools()}
  assert.deepEqual(readdirSync(join(local,'UniAIWebUI-Next','jobs')),[])
  console.log('PASS project cleanup')
}
async function vite(put,ok){
  // Use the pinned CLI outside the product to prepare a throwaway public lock,
  // without installing anything on the machine or running lifecycle hooks.
  const npm=join(process.argv[2],'UniAI-Runtime','npm','bin','npm-cli.js')
  put('package.json',{name:'vite-demo',version:'1.0.0',type:'module',devDependencies:{vite:'8.4.6'},scripts:{dev:'vite',build:'vite build',test:'node test.js'}})
  put('index.html','<!doctype html><html><head><meta charset="utf-8"></head><body><main>Starting</main><script type="module" src="/main.ts"></script></body></html>')
  put('main.ts','const title: string = "Rendered"; document.querySelector("main")!.textContent=title;const b=document.createElement("button");b.innerText="切换";b.onclick=()=>b.innerText="切换成功";document.body.append(b);')
  execFileSync(process.execPath,[npm,'install','--package-lock-only','--registry=https://registry.npmjs.org/','--ignore-scripts','--no-fund','--no-audit'],
    {cwd:project,timeout:90000,stdio:'inherit'})
  const lock=JSON.parse(readFileSync(join(project,'package-lock.json'),'utf8'))
  assert.equal(lock.packages['node_modules/vite'].integrity,'sha512-b1z0zEJbkB03Zew5iB1JBhEDjfukt/W8pSMyfe+nkXt6H5Etws8QMNrupnu2+sbvy8zwHmW7He47DrYXSgpdAw==')
  await ok('install',{online:true})
  await ok('build')
  assert.equal(existsSync(join(project,'dist')),false)
  assert.equal(existsSync(join(project,'node_modules')),false)
  console.log('PASS Vite production build with lock-only broker')
  const dev=await ok('dev',{keepPreview:true})
  try{
    const url=dev.preview.url
    assert.match(await (await fetch(url)).text(),/vite\/client/)
    const ts=await fetch(new URL('/main.ts',url),{headers:{referer:url}})
    assert.equal(ts.status,200)
    const js=await ts.text()
    assert.match(js,/Rendered/)
    assert.doesNotMatch(js,/title: string/)
    assert.equal((await fetch(new URL('/package.json',url),{headers:{referer:url}})).status,404)
    console.log('PASS Vite dev renders modules via isolated streams')
  }finally{await dev.preview.close()}
}

async function render(ok){
  const {checkPage}=await load('executor/page-check')
  const {showPreview}=await load('windows/webview')
  const {preview}=await ok('preview',{keepPreview:true})
  try{
    await showPreview(preview)
    console.log('PASS project preview opened in an independent desktop window')
    const report=await checkPage(preview.url,signal,[{click:'切换',expect:'切换成功'}])
    console.log(report.output)
    assert.equal(report.ok,true)
    assert.deepEqual(report.metrics.map(s=>s.width),[1280,390])
    const negative=await checkPage(preview.url,signal,[{click:'切换',expect:'应该不会出现的文字'}])
    assert.equal(negative.ok,false)
    assert.ok(negative.metrics.every(s=>s.fault===3))
    console.log('PASS WebView2 accepts real button changes and rejects wrong expectations')
  }finally{await preview.close()}
}

// Use the packaged Runtime, real Windows runner and publisher. Only the AI's
// structured replies are scripted, with no subscription, external prompt or
// access to a user's working clone. Exercise an actual red/green source edit.
async function iteration(){
  const {Runtime}=await load('desk/runtime')
  const folder=join(local,'源代码 副本')
  const tracked=execFileSync('git',['ls-files','-z'],{encoding:'utf8'}).split('\0').filter(Boolean)
  for(const file of tracked){
    if(!/^(?:src\/|web\/|docs\/|scripts\/|test\/|windows\/|package\.json$|README\.md$)/.test(file))continue
    const output=join(folder,file)
    mkdirSync(dirname(output),{recursive:true})
    copyFileSync(file,output)
  }
  const name='web/desk/project-ui.js'
  const before=readFileSync(join(folder,name),'utf8')
  const change={from:"'本机预览'",to:"'打开网页预览'"}
  assert.ok(before.includes(change.from))
  appendFileSync(join(folder,'test/desk/windows-engine.test.js'),[
    '',"import {readFileSync} from 'node:fs'",
    'test("preview label",()=>assert.ok(readFileSync("web/desk/project-ui.js","utf8").includes('+JSON.stringify(change.to)+')))',
    ''
  ].join('\n'))
  const steps=[]
  const rt=new Runtime({
    root:join(local,'source-iteration'),practice:join(local,'practice'),archive:false,
    catalog:()=>[{id:'local',available:true}],
    open:(_client,_root,prior)=>({id:prior?.id??randomUUID(),model:'offline',canSteer:()=>false,close(){},async ask(input,{data,step,onText}){
      steps.push(step)
      const work=body=>({action:'work',summary:'调整预览入口',...body})
      let reply
      if(step==='manager')reply=work({tools:['test']})
      else if(step==='decide'&&steps.length===2){
        assert.equal(data.toolResults[0]?.ok,false)
        assert.ok(data.toolResults[0].output.includes('preview label'),'Expected the failing label test')
        reply=work({files:[{path:name,edits:[change]}],tools:['test','build'],onPass:'submit'})
      }else if(data.delivery?.receipt)reply={answer:'已完成并核验',receipt:data.delivery.receipt}
      else throw new Error('Unexpected manager step: '+step)
      const text=JSON.stringify(reply)
      onText(text)
      return {text,tokens:null,cached:null}
    }})
  })
  const run=body=>rt.command({key:randomUUID(),...body})
  try{
    const {thread}=run({op:'open',client:'local',path:folder})
    run({op:'permission',thread,permission:'confirm',approvalMode:'manual',projectTools:true,collaborators:[]})
    const {batch}=run({op:'send',thread,client:'local',text:'修改预览入口文案，运行离线测试并构建源程序'})
    const ready=await rt.wait(batch)
    if(ready.state!=='approval'){
      console.log('Source iteration:',ready.state,ready.error,steps)
      for(const item of ready.tools??[])console.log(item.tool,item.ok,item.output.slice(0,210),item.output.slice(-1650))
    }
    assert.equal(ready.state,'approval')
    assert.deepEqual(ready.tools.map(t=>[t.tool,t.ok]),[['test',false],['test',true],['build',true]])
    assert.match(ready.tools[2].output,/PASS Windows app source build/)
    assert.equal(readFileSync(join(folder,name),'utf8'),before)
    run({op:'approve',thread,batch,revision:ready.proposal.revision})
    const result=await rt.wait(batch)
    assert.equal(result.state,'done')
    assert.equal(readFileSync(join(folder,name),'utf8'),before.replace(change.from,change.to))
    assert.equal(readFileSync(name,'utf8'),before)
    assert.equal(existsSync(join(folder,'dist')),false)
    console.log('PASS independent source iteration: scripted manager, real failing test, candidate repair, portable tests, source build, manual approval, write and readback')
    console.log(ready.tools[1].output.slice(-240))
    console.log(ready.tools[2].output.slice(-240))
  }finally{await rt.close()}
}

async function example(folder){
  const {runProjectTool,closeProjectTools}=await load('executor/project-tools')
  const {checkPage}=await load('executor/page-check')
  const source=chooseProject(folder)
  try{
    for(const tool of ['test','build','preview']){
      const task=await runProjectTool({project:source,signal,tool,keepPreview:tool==='preview'})
      if(!task.ok)console.log(task.output)
      assert.equal(task.ok,true)
      if(!task.preview)continue
      const check=await checkPage(task.preview.url,signal,[
        {click:'完成第1项',expect:'已完成 1 / 3'},
        {click:'完成第2项',expect:'已完成 2 / 3'},
        {click:'完成第3项',expect:'全部完成'},
        {click:'重新开始',expect:'已完成 0 / 3'}
      ])
      console.log(check.output)
      assert.equal(check.ok,true)
    }
    assert.equal(existsSync(join(folder,'dist')),false)
    console.log('PASS downloadable example: real tests, build, buttons and reset')
  }finally{await closeProjectTools()}
}

// Exercise the real compiler and the same Windows sandbox using an SDK in
// the CI image, without redistributing Unity, claiming a licensed editor or
// launching an editor with project scripts.
async function csharp(){
  const {runProjectTool}=await load('executor/project-tools')
  const folder=join(local,'CSharp')
  mkdirSync(join(folder,'Assets'),{recursive:true})
  mkdirSync(join(folder,'ProjectSettings'))
  writeFileSync(join(folder,'ProjectSettings','ProjectVersion.txt'),'m_EditorVersion: 2999.1.0f1\r\n')
  const p=chooseProject(folder)
  const check=()=>runProjectTool({project:p,tool:'unity',signal})
  const missing=await check()
  assert.equal(missing.ok,false)
  assert.match(missing.output,/2999\.1\.0f1/)
  const original=process.env.ProgramFiles
  const sdk=join(original,'dotnet')
  const newest=dir=>readdirSync(join(sdk,dir)).filter(n=>/^8\.0\.\d+$/.test(n)).sort((a,b)=>a.localeCompare(b,'en',{numeric:true})).pop()
  const version=newest('sdk'),core=newest('shared/Microsoft.NETCore.App'),fxr=newest('host/fxr')
  assert.ok(version&&core&&fxr,'Windows test image requires .NET 8')
  const temporary=join(local,'Program Files')
  const lib=join(temporary,'Unity/Hub/Editor/2999.1.0f1/Editor/Data')
  const runtime=join(lib,'NetCoreRuntime')
  const ref=join(lib,'NetStandard/ref/2.1.0')
  for(const dir of [runtime,ref,join(lib,'Managed/UnityEngine')])mkdirSync(dir,{recursive:true})
  copyFileSync(join(sdk,'dotnet.exe'),join(runtime,'dotnet.exe'))
  for(const part of ['host/fxr/'+fxr,'shared/Microsoft.NETCore.App/'+core])cpSync(join(sdk,part),join(runtime,part),{recursive:true})
  cpSync(join(sdk,'sdk',version,'Roslyn/bincore'),join(lib,'DotNetSdkRoslyn'),{recursive:true})
  copyFileSync(join(sdk,'packs/NETStandard.Library.Ref/2.1.0/ref/netstandard2.1/netstandard.dll'),join(ref,'netstandard.dll'))
  try{
    process.env.ProgramFiles=temporary
    const src=join(folder,'Assets','Sample.cs')
    writeFileSync(src,'#if !UNITY_EDITOR_WIN\n#error Wrong platform\n#endif\npublic class Sample { public int GetValue() => 17; }')
    const compiled=await check()
    if(!compiled.ok)console.log('Roslyn positive check:',compiled.output.slice(-700))
    assert.equal(compiled.ok,true)
    writeFileSync(src,'public class Missing {')
    const bad=await check()
    assert.equal(bad.ok,false)
    assert.match(bad.output,/CS1513/)
    assert.deepEqual(readdirSync(join(folder,'Assets')),['Sample.cs'])
    console.log('PASS independent .NET Roslyn compile, syntax failure and missing Unity version (synthetic layout)')
  }finally{process.env.ProgramFiles=original}
}
