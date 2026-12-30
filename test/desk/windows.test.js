import {test} from 'node:test'
import assert from 'node:assert/strict'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {mkdirSync,mkdtempSync,realpathSync,rmSync,writeFileSync,readdirSync} from 'node:fs'
import {WindowsExecutor,portableDiff} from '../../src/windows/executor.js'
import {windowsPart} from '../../src/executor/files.js'
import {ensureComponent,component,verifiedComponent} from '../../src/windows/components.js'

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
