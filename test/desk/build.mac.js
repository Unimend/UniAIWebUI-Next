import test from 'node:test'
import assert from 'node:assert/strict'
import {existsSync,mkdirSync,mkdtempSync,readdirSync,realpathSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {sha} from '../../src/common.js'
import {storeCopy} from '../../src/executor/files.js'
import {CodexExecutor} from '../../src/executor/codex.js'

test('自带 Codex command/exec 在只读目录运行平台 node:test，无登录、无工程脚本、无网络',{skip:process.platform!=='darwin'},async t=>{
  const root=mkdtempSync(join(realpathSync(tmpdir()),'uniai-build-mac-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const dir=join(root,'review-1')
  mkdirSync(dir)
  const engine=new CodexExecutor(root)
  const files=[
    ['页面.html','<link href="./styles.css" rel="stylesheet"><script src="./a.test.js"></script>'],
    ['styles.css','@import "missing.css";'],
    ['a.test.js',"import './dep.js'; import('./dynamic.js'); throw new Error('must not execute')"],
    ['dep.js','process.exit(43)'],
    ['dynamic.js',null],['missing.css',null],
    ['package.json','{"scripts":{"test":"never run me"}}']
  ].map(([name,text])=>{
    if (text!==null) storeCopy(dir,name,text)
    return {name,hash:text===null?null:sha(text),bytes:Buffer.byteLength(text??'')}
  })
  const before=readdirSync(dir)
  const rows=await engine.checkBuild(dir,files)
  assert.equal(rows[0].matched,2)
  assert.equal(rows[1].missing,1)
  assert.equal(rows[2].matched,1)
  assert.equal(rows[2].missing,0)
  assert.equal(rows[2].modules,true)
  assert.deepEqual(readdirSync(dir),before)
  assert.equal(readdirSync(engine.home).some(f=>f.startsWith('build-')),false)
  assert.equal(existsSync(join(engine.config,'auth.json')),false)
  assert.equal(existsSync(join(engine.config,'sessions')),false)
  await assert.rejects(engine.checkBuild(root,files),/审查目录/)
  await assert.rejects(engine.checkBuild(dir,[{...files[0],hash:sha('another version')}]),/清单不符/)
  await assert.rejects(engine.checkBuild(dir,files,AbortSignal.abort()),{name:'AbortError'})
  t.diagnostic(engine.version+' · node:test · command/exec · blank HOME · no model')
})
