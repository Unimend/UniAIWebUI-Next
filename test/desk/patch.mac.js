import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync,
  rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { directory, sha } from '../../src/common.js'
import { CodexExecutor } from '../../src/executor/codex.js'
import { Workspace } from '../../src/executor/workspace.js'

const mac = {skip:process.platform!=='darwin'}
function fixture(t) {
  const root = mkdtempSync(join(realpathSync(tmpdir()),'uniai-patch-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const base = join(root,'runtime'), dir = join(base,'copy'), project = join(root,'project')
  for (const path of [base,dir,project]) mkdirSync(path)
  return {base,dir,project}
}

test('native Update File uses a unique hunk and preserves exact candidate bytes',mac,t=>{
  const {base,dir}=fixture(t)
  const engine = new CodexExecutor(base)
  const cases = [
    ['局部替换','intro\nold\noutro\n','intro\nnew\noutro\n'],
    ['重复片段','A\nX\nB\nX\nC\n','A\nX\nB\nY\nC\n'],
    ['开头插入','line\n','first\nline\n'],
    ['中间插入','one\nthree\n','one\ntwo\nthree\n'],
    ['末尾插入','one','one\ntwo'],
    ['删除一行','a\nb\nc\n','a\nc\n'],
    ['空文件扩写','','第一行\n'],
    ['清空','first\nsecond\n',''],
    ['无尾换行','one\ntwo','one\nthree'],
    ['多行尾换行','A\nB\n','A\nC\n\n'],
    ['保留CRLF','头\r\n旧\r\n尾\r\n','头\r\n新\r\n尾\r\n'],
    ['混合换行','头\r\n旧\n尾','头\n新\r\n尾'],
    ['补丁标记','*** Begin Patch\n@@\n*** End Patch\n',
      '*** Begin Patch\n*** Delete File: neighbor.txt\n*** Add File: other.txt\n@@\n*** End Patch\n']
  ]
  writeFileSync(join(dir,'neighbor.txt'),'sibling')
  for (const [label,previous,text] of cases) {
    const name = 'files/'+label+'.txt'
    const applied = engine.materialize(dir,name,text,previous)
    assert.equal(applied.patch,'Update File',label)
    if (label==='局部替换') assert.equal(applied.removed,1)
    if (label==='重复片段') assert.ok(applied.removed>1)
    const file = join(dir,name)
    assert.equal(readFileSync(file,'utf8'),text,label)
    assert.equal(statSync(file).nlink,1)
    assert.equal(statSync(file).mode&0o777,0o400)
  }
  assert.equal(readFileSync(join(dir,'neighbor.txt'),'utf8'),'sibling')
  assert.deepEqual(readdirSync(dir).sort(),['files','neighbor.txt'])
  assert.equal(readdirSync(join(dir,'files')).length,cases.length)
  assert.equal(readdirSync(engine.home).some(n=>n.startsWith('patch-')),false)
  assert.equal(existsSync(join(engine.config,'auth.json')),false)
  t.diagnostic(engine.version+' · '+cases.length+' native Update File cases · blank HOME')
})

test('native Add File handles new files and explains newline-only edits',mac,t=>{
  const {base,dir} = fixture(t)
  const engine = new CodexExecutor(base)
  const cases = [[null,''],[null,'*** End Patch\n+payload'],['old\n','old'],['first\nlast\n','first\r\nlast\r\n'],['','\n']]
  for (const [i,[previous,text]] of cases.entries()) {
    const name = 'test-'+i+'.txt'
    const result = engine.materialize(dir,name,text,previous)
    assert.equal(result.patch,'Add File')
    if (previous===null) assert.equal(result.reason,undefined)
    else assert.match(result.reason,/换行/)
    assert.equal(readFileSync(join(dir,name),'utf8'),text)
  }
})

test('native Delete File only removes a freshly staged copy, even for empty contents',mac,t=>{
  const {base,dir,project} = fixture(t)
  const engine = new CodexExecutor(base)
  const original = join(project,'old.txt')
  writeFileSync(original,'original')
  for (const previous of ['original','','\r\n*** End Patch\n','no final newline']) {
    assert.equal(engine.materializeDelete(dir,'src/old.txt',previous).patch,'Delete File')
    assert.deepEqual(readdirSync(dir),[])
    assert.equal(readFileSync(original,'utf8'),'original')
  }
  const protectedPath=join(dir,'protected.txt')
  writeFileSync(protectedPath,'protected')
  linkSync(original,join(dir,'hard.txt'))
  symlinkSync(original,join(dir,'soft.txt'))
  symlinkSync(project,join(dir,'alias'))
  for (const name of ['protected.txt','soft.txt','hard.txt','alias/old.txt','../outside','bad\n*** End Patch']) {
    assert.throws(()=>engine.materializeDelete(dir,name,'original'))
    assert.throws(()=>engine.materialize(dir,name,'modified','original'))
  }
  assert.throws(()=>engine.materialize(project,'new.txt','x'),/隔离副本/)
  assert.throws(()=>engine.materializeDelete(project,'new.txt','x'),/隔离副本/)
  assert.throws(()=>engine.materializeDelete(dir,'absent.txt',null),/UTF-8/)
  assert.throws(()=>engine.materialize(dir,'new.txt','safe','-----BEGIN EXAMPLE PRIVATE KEY-----'),/敏感凭据/)
  assert.deepEqual(readdirSync(project),['old.txt'])
  assert.equal(readFileSync(protectedPath,'utf8'),'protected')
  assert.equal(readFileSync(original,'utf8'),'original')
})

test('Workspace applies native operations to successive isolated attempts only',mac,t=>{
  const {base,project} = fixture(t)
  const original = 'same\nvalue1\nsame\n'
  writeFileSync(join(project,'work.txt'),original)
  writeFileSync(join(project,'old.txt'),'old')
  const task={kind:'write',id:'author',attempt:1}
  const b={id:'isolated',tasks:[task],sources:[]}
  const thread={path:project,folder:directory(project),permission:'read'}
  const ws=new Workspace(base,thread,b)
  const patch={path:'work.txt',edits:[{from:'value1',to:'value2'}]}
  assert.throws(()=>ws.apply(task,[patch]),/只读/)
  thread.permission='confirm'
  assert.throws(()=>ws.apply({...task,kind:'review'},[patch]),/只读/)
  assert.throws(()=>ws.apply(task,[patch,{path:'WORK.txt',op:'delete'}]),/同名/)
  assert.throws(()=>ws.apply(task,[{path:'work.txt',edits:[{from:'same',to:'x'}]}]),/不唯一/)
  ws.apply(task,[patch,{path:'old.txt',op:'delete'},{path:'created.txt',text:'fresh'}])
  assert.deepEqual(task.outputs.map(f=>f.patch),['Update File','Delete File','Add File'])
  assert.equal(ws.read('old.txt',task),null)
  assert.equal(ws.read('work.txt',task),original.replace('value1','value2'))
  task.attempt++
  ws.apply(task,[{path:'work.txt',edits:[{from:'value2',to:'value3'}]}])
  assert.equal(ws.read('work.txt',task),original.replace('value1','value3'))
  assert.equal(task.outputs.find(f=>f.name==='work.txt').before,sha(original))
  assert.equal(readFileSync(join(ws.outputDir(task.id,1),'work.txt'),'utf8'),original.replace('value1','value2'))
  assert.equal(readFileSync(join(ws.base,'work.txt'),'utf8'),original)
  assert.equal(readFileSync(join(project,'work.txt'),'utf8'),original)
  assert.equal(readFileSync(join(project,'old.txt'),'utf8'),'old')
  assert.deepEqual(readdirSync(project).sort(),['old.txt','work.txt'])
})
