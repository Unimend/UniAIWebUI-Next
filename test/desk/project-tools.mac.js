import test from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,writeFileSync,existsSync,symlinkSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {setTimeout as delay} from 'node:timers/promises'
import {chooseProject} from '../../src/executor/files.js'
import {runProjectTool,closeProjectTools} from '../../src/executor/project-tools.js'
import {Workspace} from '../../src/executor/workspace.js'

const mac=(name,fn)=>test('本机工程工具 · '+name,{skip:process.platform!=='darwin'},fn)

function sample(t) {
  const base=mkdtempSync(join(realpathSync(tmpdir()),'uniai-job-smoke-'))
  const root=join(base,'页面 · 本机样例')
  mkdirSync(root)
  const project={...chooseProject(root),permission:'confirm'}
  t.after(async()=>{await closeProjectTools();rmSync(base,{recursive:true,force:true})})
  const put=(file,data,options)=>writeFileSync(join(root,file),typeof data==='string'?data:JSON.stringify(data),options)
  const run=(tool,options={})=>runProjectTool({project,tool,...options})
  return {root,base,project,put,run}
}

mac('离线 npm ci 安装本地合成包，禁钩子，测试、构建、预览复用隔离依赖',async t=>{
  const {root,put,run}=sample(t)
  const pkg={name:'local-project',version:'1.0.0',dependencies:{example:'file:./pkg'},scripts:{
    postinstall:'exit 11',pretest:'exit 12',posttest:'exit 13',test:'node --test test.mjs',build:'node build.mjs'
  }}
  mkdirSync(join(root,'pkg'))
  put('pkg/package.json',{name:'example',version:'1.0.0',main:'index.js',scripts:{postinstall:'exit 14'}})
  put('pkg/index.js','module.exports="local-module";')
  put('package.json',pkg)
  put('package-lock.json',{name:pkg.name,version:pkg.version,lockfileVersion:3,
    packages:{'':{name:pkg.name,version:pkg.version,dependencies:pkg.dependencies},
      'node_modules/example':{version:'1.0.0',resolved:'file:pkg'}}})
  put('test.mjs',[
    'import test from "node:test";import assert from "node:assert/strict";import example from "example";',
    'test("loaded-module",()=>assert.equal(example,"local-module"));'
  ].join('\n'))
  put('build.mjs',[
    'import {writeFileSync,mkdirSync} from "node:fs";import example from "example";',
    'mkdirSync("dist");writeFileSync("dist/index.html","<h1>"+example+"</h1>");',
    'writeFileSync("dist/site.js","console.log(42)");console.log("built-page");'
  ].join('\n'))
  const result=await run('install')
  assert.ok(result.ok,result.output)
  assert.ok(result.cacheExpiresAt>Date.now())
  const checks=await run('test')
  assert.ok(checks.ok,checks.output)
  assert.match(checks.output,/loaded-module/)
  assert.equal(checks.dependencySource,'隔离安装缓存')
  const build=await run('build')
  assert.ok(build.ok,build.output)
  assert.match(build.output,/built-page/)
  const page=await run('preview',{keepPreview:true})
  assert.ok(page.ok,page.output)
  assert.match(page.output,/dist\/index.html/)
  assert.equal(build.hash,page.hash)
  const {url,expiresAt,close}=page.preview
  assert.ok(expiresAt>Date.now()&&expiresAt<=Date.now()+600000)
  assert.match(url,/^http:\/\/127\.0\.0\.1:\d+\/\?preview=[a-f0-9]{32}$/)
  const document=await fetch(url)
  assert.equal(await document.text(),'<h1>local-module</h1>')
  assert.match(document.headers.get('content-security-policy'),/default-src 'none'/)
  assert.ok(!document.headers.has('access-control-allow-origin'))
  const asset=new URL('/site.js',url)
  assert.equal((await fetch(asset)).status,404)
  assert.equal((await fetch(new URL('/',url))).status,404)
  assert.equal((await fetch(url,{method:'POST'})).status,404)
  assert.equal(await (await fetch(asset,{headers:{referer:url}})).text(),'console.log(42)')
  await close()
  await close()
  await assert.rejects(fetch(url))
  assert.equal(existsSync(join(root,'node_modules')),false)
  assert.equal(existsSync(join(root,'dist')),false)
  put('package.json',{...pkg,version:'1.0.1'})
  const changed=await run('build')
  assert.equal(changed.ok,false)
  assert.notEqual(changed.dependencySource,'隔离安装缓存')
})

mac('真实 Codex 补丁、未冻结的管家与助手候选，脚本和预览不改正式工程',async t=>{
  const {root,base,project,put,run}=sample(t)
  put('index.html','<h1>first</h1>')
  put('.env','example only')
  put('retired.js','const old=true')
  put('package.json',{name:'sample',scripts:{test:'node verify.mjs'}})
  put('verify.mjs',[
    'import {existsSync,readFileSync,writeFileSync} from "node:fs";',
    'import assert from "node:assert/strict";',
    'assert.equal(existsSync(".env"),false);',
    'assert.equal(existsSync("retired.js"),false);',
    'assert.equal(readFileSync("new.css","utf8"),"body{color:red}");',
    'assert.equal(process.env.CODEX_HOME,undefined);',
    'assert.equal(readFileSync("index.html","utf8"),"<h1>next</h1>");',
    'assert.throws(()=>writeFileSync('+JSON.stringify(join(root,'index.html'))+',"wrong"),/EPERM|EACCES/);',
    'writeFileSync("index.html","temporary"); console.log("verified-copy");'
  ].join('\n'))
  const actor={id:'manager',attempt:1,kind:'write'}
  const helper={id:'designer',attempt:1,kind:'write',status:'done'}
  const ws=new Workspace(base,project,{id:'check',author:actor,tasks:[helper],sources:[]})
  ws.apply(actor,[{path:'index.html',text:'<h1>next</h1>'},{path:'retired.js',op:'delete'}])
  ws.apply(helper,[{path:'new.css',text:'body{color:red}'}])
  assert.equal(ws.b.proposal,undefined)
  const checked=await run('test',{ws})
  assert.ok(checked.ok,checked.output)
  assert.match(checked.output,/verified-copy/)
  assert.equal(ws.read('index.html'),'<h1>next</h1>')
  const preview=await run('preview',{ws,keepPreview:true})
  assert.ok(preview.ok,preview.output)
  const {url}=preview.preview
  const asset=name=>fetch(new URL(name,url),{headers:{referer:url}})
  assert.equal(await (await fetch(url)).text(),'<h1>next</h1>')
  assert.equal(await (await asset('/new.css')).text(),'body{color:red}')
  assert.equal((await asset('/retired.js')).status,404)
  assert.equal(ws.b.proposal,undefined)
  await preview.preview.close()
  assert.equal(existsSync(join(root,'new.css')),false)
  assert.equal(readFileSync(join(root,'retired.js'),'utf8'),'const old=true')
  assert.equal(readFileSync(join(root,'index.html'),'utf8'),'<h1>first</h1>')
})

mac('工程已有 bin 链接在副本内运行，输出仅留在隔离副本',async t=>{
  const {root,put,run}=sample(t)
  for(const folder of ['.bin','fixture'])mkdirSync(join(root,'node_modules',folder),{recursive:true})
  put('node_modules/fixture/task.js','#!/usr/bin/env node\nrequire("fs").writeFileSync("temp.txt","demo");console.log("build-ok")\n',{mode:0o755})
  symlinkSync('../fixture/task.js',join(root,'node_modules','.bin','fixture'))
  put('package.json',{scripts:{build:'fixture'}})
  const result=await run('build')
  assert.equal(result.ok,true,result.output)
  assert.equal(result.dependencySource,'工程已有依赖副本')
  assert.match(result.output,/build-ok/)
  assert.equal(existsSync(join(root,'temp.txt')),false)
})

mac('脚本失败、取消和输出过长有明确结果',async t=>{
  const {put,run}=sample(t)
  const scripts={test:'node slow.mjs',build:'node error.mjs'}
  put('package.json',{scripts})
  put('slow.mjs','setTimeout(()=>{},40000)')
  put('error.mjs','process.stdout.write("a".repeat(30000)+"[last-diagnostic]");process.exitCode=23')
  const result=await run('build')
  assert.equal(result.ok,false)
  assert.equal(result.exitCode,23)
  assert.match(result.output,/last-diagnostic/)
  assert.ok(result.output.length<12100&&result.truncated)
  const abort=new AbortController()
  const start=Date.now()
  const pending=run('test',{signal:abort.signal})
  await delay(380)
  abort.abort()
  await assert.rejects(pending,{name:'AbortError'})
  assert.ok(Date.now()-start<10000)
})

mac('Git 状态与变更统计不修改索引，不执行钩子，不输出正文',async t=>{
  const {base,root,put,run}=sample(t)
  const bin=['/Library/Developer/CommandLineTools/usr/bin/git','/Applications/Xcode.app/Contents/Developer/usr/bin/git'].find(existsSync)
  if(!bin)return t.skip('本机没有 Git')
  const git=(...args)=>execFileSync(bin,args,{cwd:root,env:{HOME:base,LANG:'C',PATH:'/usr/bin:/bin',GIT_CONFIG_NOSYSTEM:'1'}})
  git('init','-q')
  put('demo.js','// staged\n')
  git('add','demo.js')
  put('demo.js','// modified\n')
  put('untracked.html','<p>hello</p>')
  put('.env','ignore=1')
  put('.gitignore','ignored.txt\n')
  put('ignored.txt','ignored')
  const original=readFileSync(join(root,'.git/index'))
  const status=await run('git-status')
  assert.ok(status.ok,status.output)
  assert.match(status.output,/AM demo\.js/)
  assert.match(status.output,/\?\? untracked\.html/)
  assert.doesNotMatch(status.output,/\.env|modified|staged|ignored\.txt/)
  const diff=await run('git-diff')
  assert.ok(diff.ok,diff.output)
  assert.match(diff.output,/暂存区 1\t0\tdemo\.js/)
  assert.match(diff.output,/工作区 1\t1\tdemo\.js/)
  assert.deepEqual(readFileSync(join(root,'.git/index')),original)
})

mac('匹配的 Unity 编译器离线编译脚本并识别 C# 语法错误',async t=>{
  const {root,put,run}=sample(t)
  const editors=['2022.3.52f1c1','6000.3.23f1'].filter(v=>existsSync('/Applications/Unity/'+v+'/Unity.app/Contents'))
  if(!editors.length)return t.skip('未安装这两个样例版本')
  mkdirSync(join(root,'ProjectSettings'))
  mkdirSync(join(root,'Assets'))
  for(const version of editors) {
    put('ProjectSettings/ProjectVersion.txt','m_EditorVersion: '+version+'\n')
    put('Assets/角色.cs','using UnityEngine; public class Hero : MonoBehaviour { void Start(){Debug.Log("sample");} }')
    const ok=await run('unity')
    assert.ok(ok.ok,ok.output)
    assert.equal(existsSync(join(root,'Library')),false)
    put('Assets/角色.cs','class Test { broken; }')
    const invalid=await run('unity')
    assert.equal(invalid.ok,false)
    assert.match(invalid.output,/error CS/)
  }
})
