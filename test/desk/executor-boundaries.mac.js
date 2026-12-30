import test from 'node:test'
import assert from 'node:assert/strict'
import { linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync,
  rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CodexExecutor } from '../../src/executor/codex.js'
import { MAX_FILE, safeText } from '../../src/executor/files.js'

// Negative preflight only. Do not construct a CLI or open a client. If the
// guard ever falls through to private command dispatch, it raises a TypeError
// instead of the specific material error required by these assertions.
function fixture(t) {
  const root = mkdtempSync(join(realpathSync(tmpdir()),'uniai-material-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const dir = join(root,'copy')
  mkdirSync(dir)
  return {root,dir,guard:Object.create(CodexExecutor.prototype)}
}

test('Managed Codex material guard limits UTF-8 bytes and rejects invalid input before creating any parents',t=>{
  const {dir,guard} = fixture(t)
  const boundary = '界'.repeat(MAX_FILE/3)
  assert.equal(Buffer.byteLength(safeText(boundary)),MAX_FILE)
  for (const text of [boundary+'x','a'.repeat(MAX_FILE+1),'\ud800','prefix\0suffix','a\x01b',null]) {
    assert.throws(()=>guard.materialize(dir,'new/page.txt',text),/UTF-8/)
  }
  assert.throws(()=>guard.materialize(dir,'new/page.txt','a\rb'),/CR/)
  const sensitive = '-----BEGIN EXAMPLE PRIVATE KEY-----\nsynthetic test only'
  assert.throws(()=>guard.materialize(dir,'new/page.txt',sensitive),/敏感凭据/)
  assert.deepEqual(readdirSync(dir),[])
})

test('Managed Codex material guard rejects hidden, out-of-scope and multi-line names before patch dispatch',t=>{
  const {root,dir,guard} = fixture(t)
  for (const name of ['../wrong.txt','/outside.txt','sub/../bad','sub/.git/config','sub/.env',
    'sub/auth.json','sub/key.pem','sub/node_modules/a.js','sub/a.sqlite','sub/a\ud800','sub/a\\b',
    'sub/a\n*** Add File: wrong.txt','sub/b\r*** End Patch']) {
    assert.throws(()=>guard.materialize(dir,name,'example'),/越界路径/)
    assert.throws(()=>guard.readCandidate(dir,name),/越界路径/)
  }
  assert.deepEqual(readdirSync(dir),[])
  assert.deepEqual(readdirSync(root),['copy'])
})

test('Managed Codex candidate guard rejects aliases, overwritten copies and malformed bytes before read or check',t=>{
  const {root,dir,guard} = fixture(t)
  const sibling = join(root,'adjacent')
  mkdirSync(sibling)
  const canary = join(sibling,'original.txt')
  writeFileSync(canary,'unchanged')
  symlinkSync(sibling,join(dir,'alias'))
  symlinkSync(canary,join(dir,'linked.txt'))
  symlinkSync(join(sibling,'absent'),join(dir,'dangling.txt'))
  linkSync(canary,join(dir,'hard.txt'))
  writeFileSync(join(dir,'bad.js'),Buffer.from([0xc3,0x28]))
  writeFileSync(join(dir,'existing.txt'),'existing')
  assert.throws(()=>guard.materialize(dir,'alias/new.txt','test'),/链接/)
  for (const name of ['alias/original.txt','linked.txt','dangling.txt','hard.txt']) {
    assert.throws(()=>guard.readCandidate(dir,name),/链接/)
  }
  assert.throws(()=>guard.materialize(dir,'existing.txt','replacement'),/已经存在/)
  assert.throws(()=>guard.readCandidate(dir,'bad.js'),/UTF-8/)
  assert.throws(()=>guard.readCandidate(dir,'missing.txt'),/缺少审查文件/)
  assert.equal(readFileSync(join(dir,'existing.txt'),'utf8'),'existing')
  assert.equal(readFileSync(canary,'utf8'),'unchanged')
  assert.deepEqual(readdirSync(sibling),['original.txt'])
})
