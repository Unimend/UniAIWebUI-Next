import test from 'node:test'
import assert from 'node:assert/strict'
import {existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {sha} from '../../src/common.js'
import {CodexExecutor} from '../../src/executor/codex.js'

test('封装 Codex 原生文件接口仅取回同一审查版本的文本与元数据，支持中文目录和空文件',{skip:process.platform!=='darwin'},async t=>{
  const base=mkdtempSync(join(realpathSync(tmpdir()),'uniai-read-copy-'))
  const dir=join(base,'review-1')
  t.after(()=>rmSync(base,{recursive:true,force:true,maxRetries:3}))
  const engine=new CodexExecutor(base)
  mkdirSync(join(dir,'文档'),{recursive:true})
  const expected=new Map([['文档/检查.md','春潮\r\n'],['空.txt',''],['old.html',null]])
  const files=[...expected].map(([name,text])=>{
    if (text!=null) writeFileSync(join(dir,name),text,{flag:'wx',mode:0o400})
    return {name,hash:text===null?null:sha(text),bytes:Buffer.byteLength(text??'')}
  })
  const actual=await engine.readRevision(dir,files)
  assert.deepEqual(actual,expected)
  await assert.rejects(engine.readRevision(base,files),/隔离审查副本/)
  await assert.rejects(engine.readRevision(dir,[{...files[0],hash:sha('stale')}]),/已改变/)
  assert.equal(existsSync(join(engine.config,'auth.json')),false)
  assert.equal(existsSync(join(engine.config,'sessions')),false)
})
