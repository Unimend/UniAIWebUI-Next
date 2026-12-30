import test from 'node:test'
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {copyFileSync,mkdirSync,mkdtempSync,readdirSync,realpathSync,rmSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {directory,sha} from '../../src/common.js'
import {buildArgs,receipt} from '../../src/executor/build.js'
import {resourceReport} from '../../src/executor/assets.js'
import {readText,storeCopy} from '../../src/executor/files.js'
import {Workspace,versionId} from '../../src/executor/workspace.js'
import {desk} from './fixtures.js'

const fixture=(name,text)=>({name,text,bytes:Buffer.byteLength(text??''),hash:text===null?null:sha(text)})

// The standalone worker test is offline. Run only the two trusted modules,
// without inheriting the outer test runner environment or a user's profile.
function isolated(t,files,sources=[]) {
  const cwd=mkdtempSync(join(realpathSync(tmpdir()),'uniai-trusted-build-'))
  t.after(()=>rmSync(cwd,{recursive:true,force:true}))
  const body=JSON.stringify({files,sources})
  for (const [name,output] of [['assets.js','assets.mjs'],['build-runner.mjs','build-runner.mjs']]) {
    copyFileSync(new URL('../../src/executor/'+name,import.meta.url),join(cwd,output))
  }
  writeFileSync(join(cwd,'manifest.json'),body,{flag:'wx',mode:0o400})
  const proc=spawnSync(buildArgs[0],buildArgs.slice(1),{cwd,encoding:'utf8',timeout:8000,
    env:{HOME:cwd,TMPDIR:cwd,PATH:'/usr/bin:/bin'}})
  assert.deepEqual(readdirSync(cwd).sort(),['assets.mjs','build-runner.mjs','manifest.json'])
  return {proc,body}
}

test('隔离 node:test 只解析静态引用，工程测试、动态模块和顶层语句均不执行',t=>{
  const files=[
    fixture('index.html','<link href="./web/site.css?v=3#dark" rel=stylesheet><script type=module src="web/main.js"></script>'),
    fixture('web/site.css','@import url("../base.css") layer(base); .a { color: red }'),
    fixture('base.css','@layer top, nested; @import "./web/site.css";'),
    fixture('web/main.js',[
      "import './dep.test.js'; export {thing} from '../src.mjs'; import './gone.js';",
      "import('./later.js'); const read = 'import " + '"./later.js"' + "';",
      "throw new Error('project code must never run'); process.exit(44)"
    ].join('\n')),
    fixture('web/dep.test.js',"throw new Error('never discover project tests')"),
    fixture('src.mjs','export const thing = 1'), fixture('web/gone.js',null),fixture('web/later.js',null),
    fixture('package.json','{"scripts":{"test":"do-not-run"}}')
  ]
  const {proc,body}=isolated(t,files)
  assert.equal(proc.status,0,proc.stdout+proc.stderr)
  const rows=receipt(proc.stdout,body,files.length)
  assert.deepEqual(rows.map(r=>r.matched),[2,1,1,2,0,0,0,0,0])
  assert.equal(rows[3].missing,1)
  assert.equal(rows[3].example,'web/gone.js')
  assert.equal(rows[3].modules,true)
  assert.equal(rows[3].unverified,0)
  assert.throws(()=>receipt(proc.stdout,body+' ',files.length),/版本/)
  assert.throws(()=>receipt(proc.stdout+proc.stdout,body,files.length),/完整回执/)
})

test('清单版本不符时 node:test 失败，不能复用成功回执',t=>{
  const {proc}=isolated(t,[{...fixture('item.js','throw 1'),hash:sha('older')}])
  assert.notEqual(proc.status,0)
  assert.match(proc.stdout,/not ok/)
})

test('只判断已知授权范围内的明确引用，忽略注释、片段、脚本字面量、外部地址和不能静态求值的路径',()=>{
  const html=[
    '<!-- <script src="old.js"></script> -->',
    '<script>const s = \'<link rel="stylesheet" href="gone.css">\'</script>',
    '<textarea><script src="old.js"></script></textarea>',
    '<template><link rel="stylesheet" href="gone.css"></template>',
    '<script type="application/json" src="old.js"></script>',
    '<span title=\'<script src="old.js">\'></span>',
    '<a href="#gone.css">go</a>',
    '<link rel="preconnect" href="gone.css">',
    '<link REL="alternate stylesheet" href="../shared/a%20b.css" media="screen">',
    '<LINK HREF="./%E6%9C%AC%E5%9C%B0.css?v=3#dark" REL=StyleSheet>',
    '<script src="vendor.js?cache=2"></script>',
    '<script src="https://assets.invalid/old.js"></script>',
    '<script src="//assets.invalid/old.js"></script>',
    '<script src="/old.js"></script>',
    '<script src="../../old.js"></script>',
    '<script src="{{old.js}}"></script>',
    '<script src="not-in-sparse-copy.js"></script>'
  ].join('\n')
  const files=[fixture('pages/index.html',html),
    fixture('pages/本地.css',''),fixture('pages/old.js',null),fixture('pages/gone.css',null)]
  const known=[fixture('shared/a b.css','body{}'),fixture('pages/vendor.js',''),fixture('old.js',null)]
  const [result]=resourceReport(files,known)
  assert.deepEqual([result.matched,result.unverified,result.missing],[3,6,0])
  assert.equal(result.example,null)
  const [base]=resourceReport([fixture('pages/app.html',
    '<script src="old.js"></script><base href="../external/">')],known.concat(files))
  assert.deepEqual([base.matched,base.unverified,base.missing],[0,1,0])
})

test('多层 CSS 引用逐个文件核对，循环、字符串、选择器、注释与嵌套声明不误判',()=>{
  const files=[
    fixture('site/main.css','@charset "UTF-8"; /* @import "gone.css"; */ @layer a,b; @import url("./theme/colors.css") layer(a);'),
    fixture('site/theme/colors.css',"@import '../main.css'; @import 'ghost.css'; .a { content: '@import \"gone.css\"'; }"),
    fixture('site/other.css','@media print { @import "gone.css"; }'),
    fixture('site/theme/ghost.css',null),fixture('site/gone.css',null),fixture('site/theme/gone.css',null)
  ]
  const rows=resourceReport(files,[fixture('site/theme/ghost.css','old')])
  assert.deepEqual(rows.slice(0,3).map(r=>[r.matched,r.missing]),[[1,0],[1,1],[0,0]])
  assert.equal(rows[1].example,'site/theme/ghost.css')
  const [many]=resourceReport([fixture('a.css','@import "blank.css";'.repeat(600)),fixture('blank.css','')],[])
  assert.deepEqual([many.matched,many.unverified],[512,88])
})

function workspace(t,checkBuild) {
  const root=mkdtempSync(join(realpathSync(tmpdir()),'uniai-build-workspace-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const path=join(root,'project')
  mkdirSync(path)
  class Engine {
    materialize(dir,name,text) {storeCopy(dir,name,text)}
    readCandidate(dir,name) {return readText(dir,name).text}
    checkSyntax() {return '合成语法检查'}
  }
  if (checkBuild) Engine.prototype.checkBuild=checkBuild
  const task={id:'dev',kind:'write',attempt:1}
  const b={id:'sample',sources:[],tasks:[task]}
  const ws=new Workspace(root,{path,folder:directory(path),permission:'confirm'},b,Engine)
  return {path,task,b,ws}
}

test('冻结时缺失引用归属原作者，修复后重新封版，不增加授权写入、候选数量或自动读取其它工程文件',async t=>{
  const {ws,path,task,b}=workspace(t)
  writeFileSync(join(path,'base.css'),'html {}')
  writeFileSync(join(path,'independent.js'),'throw 1')
  ws.source('base.css')
  ws.source('missing.css')
  const html='<link rel=stylesheet href=missing.css><script src="independent.js"></script>'
  ws.apply(task,[{path:'index.html',text:html}])
  const first=await ws.freeze()
  assert.equal(first.checks.length,first.files.length)
  assert.equal(first.checks[0].ok,false)
  assert.match(first.checks[0].detail,/missing\.css/)
  assert.match(first.checks[0].detail,/未启用隔离 node:test/)
  assert.equal(first.checks[0].items.at(-1).unverified,1)
  assert.equal(first.revision,versionId(first))
  assert.ok(!b.sources.some(f=>f.name==='independent.js'))
  task.attempt++
  ws.apply(task,[{path:'index.html',edits:[{from:'missing.css',to:'base.css'}]}])
  const second=await ws.freeze()
  assert.equal(second.checks[0].ok,true)
  assert.equal(second.checks[0].items.at(-1).matched,1)
  assert.notEqual(first.revision,second.revision)
  assert.equal(second.revision,versionId(second))
  const modified=structuredClone(second)
  modified.checks[0].items[1].skipped=false
  assert.notEqual(second.revision,versionId(modified))
  assert.deepEqual(readdirSync(path).sort(),['base.css','independent.js'])
})

test('检查服务异常、回执不全、停止或检查期间副本变化均阻止封版，不能当作内容错误',async t=>{
  for (const problem of ['unavailable','incomplete','malformed','changed','stopped']) await t.test(problem,async t=>{
    const controller=new AbortController()
    const {ws,path,task,b}=workspace(t,async(dir,files,signal)=>{
      assert.equal(signal,controller.signal)
      if (problem==='unavailable') throw new Error('检查服务离线')
      if (problem==='incomplete') return []
      if (problem==='malformed') return [{}]
      if (problem==='changed') storeCopy(dir,files[0].name,'changed')
      if (problem==='stopped') controller.abort()
      return [{matched:0,missing:0,unverified:0,example:null,modules:false}]
    })
    writeFileSync(join(path,'removed.css'),'html{}')
    ws.apply(task,[{path:'removed.css',op:'delete'}])
    await assert.rejects(ws.freeze(controller.signal),error=>{
      assert.match(error.message,/检查服务离线|完整清单|明确结论|候选副本已改变|aborted/)
      return !error.invalidContent
    })
    assert.equal(b.proposal,undefined)
    assert.equal(readText(path,'removed.css').text,'html{}')
  })
})

test('Runtime 仅为证实的缺失引用退回原作者，复审新版本后等待 T05，拒绝不误写',async t=>{
  const d=desk(t,({step,data})=>{
    if (step==='manager') return {action:'plan',tasks:[
      {id:'author',role:'前端',kind:'write',brief:'准备网页',paths:['theme.css','old.css']}
    ]}
    if (step==='write') return {summary:'已改动',files:[data.attempt===1?
      {path:'index.html',text:'<link rel="stylesheet" href="old.css">'}:
      {path:'index.html',edits:[{from:'old.css',to:'theme.css'}]}]}
    if (step==='review') return {summary:'检查完成',verdict:'pass'}
    throw new Error('未授权的后续调用')
  })
  writeFileSync(join(d.path,'theme.css'),'body { color: navy; }')
  const thread=d.project()
  const b=await d.send(thread,'准备样例')
  assert.equal(b.state,'approval',b.error)
  assert.deepEqual(b.reviews.map(r=>r.verdict),['return','pass'])
  const authors=d.calls.filter(c=>c.step==='write')
  assert.equal(authors[0].id,authors[1].id)
  assert.match(authors[1].data.fix,/old\.css/)
  const reviews=d.calls.filter(c=>c.step==='review')
  assert.notEqual(reviews[0].data.revision,reviews[1].data.revision)
  assert.deepEqual(reviews.map(r=>r.data.checks[0].ok),[false,true])
  assert.equal(b.proposal.revision,reviews[1].data.revision)
  assert.deepEqual(readdirSync(d.path),['theme.css'])
  d.command('reject',{thread,batch:b.id,revision:b.proposal.revision})
  assert.equal(d.store.batch(b.id).state,'rejected')
  assert.equal(d.store.publication(b.id),undefined)
  assert.deepEqual(readdirSync(d.path),['theme.css'])
})
