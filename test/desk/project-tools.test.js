import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,symlinkSync,writeFileSync,existsSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {runProjectTool,projectTools} from '../../src/executor/project-tools.js'
import {chooseProject} from '../../src/executor/files.js'
import {Workspace} from '../../src/executor/workspace.js'
import {scratch,snapshotProject,copyDependencies} from '../../src/executor/project-snapshot.js'
import {diagnostic} from '../../src/executor/project-sandbox.js'

function fixture(t){
  const base=mkdtempSync(join(realpathSync(tmpdir()),'uniai-exec-'))
  t.after(()=>rmSync(base,{force:true,recursive:true}))
  const root=join(base,'工程资料'),db=join(base,'work')
  for(const path of [root,db])mkdirSync(path)
  const project={...chooseProject(root),permission:'confirm'}
  const ctx=scratch(project)
  t.after(ctx.drop)
  return {base,root,db,project,ctx}
}

test('工程操作只接受既定名称，拒绝页面传来的 argv、任意命令、额外路径与擅自联网',async()=>{
  assert.equal(Object.isFrozen(projectTools),true)
  for(const options of [{tool:'test -v'},{tool:'shell'},{tool:'toString'},{tool:'test',argv:[]},
    {tool:'build',cwd:'/tmp'},{tool:'preview',env:{}},{tool:'test',online:true},{tool:'test',keepPreview:true},
    {tool:'install',ws:{},online:true},{tool:'install',online:'true'}])
    await assert.rejects(runProjectTool(options),/工程|联网|预览/)
})

test('副本仅覆盖当前管家和完成助手的有效输出，保留原件，更改后拒绝复用',async t=>{
  const {project,db,root,ctx}=fixture(t)
  const base=join(root,'index.html')
  writeFileSync(base,'old')
  writeFileSync(join(root,'gone.js'),'gone')
  writeFileSync(join(root,'important.txt'),'reference')
  const author={kind:'write',id:'manager',attempt:1}
  const helper={kind:'write',id:'frontend',attempt:1,status:'done'}
  const unapproved={kind:'write',id:'other',attempt:1,status:'running'}
  class Engine {
    materialize(dir,name,body){writeFileSync(join(dir,name),body)}
  }
  const ws=new Workspace(db,project,{id:'batch',author,sources:[],tasks:[helper,unapproved]},Engine)
  ws.apply(author,[{path:'index.html',text:'draft'},{path:'gone.js',op:'delete'}])
  ws.apply(helper,[{path:'styles.css',text:'.card{}'}])
  ws.apply(unapproved,[{path:'unstable.js',text:'hidden'}])
  const snap=await snapshotProject(ctx,{ws,project,tool:'build'})
  const read=name=>readFileSync(join(ctx.work,name),'utf8')
  assert.equal(read('index.html'),'draft')
  assert.equal(read('styles.css'),'.card{}')
  assert.equal(read('important.txt'),'reference')
  assert.equal(existsSync(join(ctx.work,'gone.js')),false)
  assert.equal(existsSync(join(ctx.work,'unstable.js')),false)
  assert.equal(readFileSync(base,'utf8'),'old')
  assert.equal(existsSync(join(root,'styles.css')),false)
  assert.equal(readFileSync(join(root,'gone.js'),'utf8'),'gone')
  await snap.verify()
  writeFileSync(join(root,'important.txt'),'v2')
  await assert.rejects(snap.verify(),/变化|更改/)
})

test('工程副本不带私有设置、链接、凭据和不属于工程的目录，允许图片和较大的锁文件',async t=>{
  const {project,root,base,ctx}=fixture(t)
  writeFileSync(join(base,'fixture.txt'),'unrelated')
  symlinkSync(join(base,'fixture.txt'),join(root,'linked.txt'))
  writeFileSync(join(root,'.npmrc'),'must-not-copy')
  writeFileSync(join(root,'.env'),'must-not-copy')
  writeFileSync(join(root,'credentials.json'),'must-not-copy')
  writeFileSync(join(root,'feature.json'),'{"password":"synthetic-password-123456"}')
  writeFileSync(join(root,'package-lock.json'),JSON.stringify({lockfileVersion:3,packages:{},test:'文'.repeat(170000)}))
  writeFileSync(join(root,'icon.png'),Buffer.from([0,1,2,3,4]))
  const snap=await snapshotProject(ctx,{project,tool:'test'})
  await snap.verify()
  assert.deepEqual([...snap.files.keys()].sort(),['icon.png','package-lock.json'])
  for(const name of ['.env','.npmrc','linked.txt','credentials.json','feature.json'])
    assert.equal(existsSync(join(ctx.work,name)),false)
  const source=join(root,'node_modules')
  mkdirSync(source)
  symlinkSync(join(base,'fixture.txt'),join(source,'other'))
  await assert.rejects(copyDependencies(source,ctx.work),/目录外/)
})

test('依赖只复制本工程内容，内部 bin 链接改指向副本',async t=>{
  const {root,ctx}=fixture(t)
  const source=join(root,'node_modules')
  mkdirSync(join(source,'.bin'),{recursive:true})
  mkdirSync(join(source,'example'))
  writeFileSync(join(source,'example','tool.js'),'test',{mode:0o755})
  symlinkSync('../example/tool.js',join(source,'.bin','tool'))
  assert.equal(await copyDependencies(source,ctx.work),true)
  const copy=join(ctx.work,'node_modules','.bin','tool')
  assert.equal(realpathSync(copy),join(ctx.work,'node_modules','example','tool.js'))
  writeFileSync(copy,'changed')
  assert.equal(readFileSync(join(source,'example','tool.js'),'utf8'),'test')
})

test('项目工具输出过滤控制字符、私密诊断行与临时目录',()=>{
  const text=diagnostic('\x1b[31merror\x1b[0m\npassword = fake\n/private/example src.js\napi_key: never-show\nOK',['/private/example'])
  assert.match(text,/^error/)
  assert.match(text,/\. src\.js/)
  assert.match(text,/OK$/)
  assert.doesNotMatch(text,/fake|never-show|private\/example|\x1b/)
})

test('取消和无效联网安装的请求不会进入执行阶段',async t=>{
  const {root,project}=fixture(t)
  await assert.rejects(runProjectTool({project,tool:'test',signal:AbortSignal.abort()}),{name:'AbortError'})
  if(process.platform!=='darwin')return
  writeFileSync(join(root,'package.json'),'{"name":"offline-example"}')
  writeFileSync(join(root,'package-lock.json'),JSON.stringify({lockfileVersion:3,packages:{'':{},'node_modules/wrong':{resolved:'example:invalid'}}}))
  const result=await runProjectTool({project,tool:'install',online:true})
  assert.equal(result.ok,false)
  assert.equal(result.exitCode,null)
  assert.match(result.output,/官方仓库/)
  writeFileSync(join(root,'package.json'),JSON.stringify({name:'offline-example',dependencies:{foreign:'file:outside'}}))
  writeFileSync(join(root,'package-lock.json'),JSON.stringify({lockfileVersion:3,packages:{'':{}}}))
  const foreign=await runProjectTool({project,tool:'install',online:true})
  assert.equal(foreign.exitCode,null)
  assert.equal(foreign.ok,false)
  assert.match(foreign.output,/外部链接/)
})
