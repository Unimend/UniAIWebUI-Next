import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { checkedCommand } from '../../src/executor/command.js'
import { CodexExecutor } from '../../src/executor/codex.js'

test('自带 Codex command/exec · 无登录读取受限副本并拒绝相邻材料和写操作',{skip:process.platform!=='darwin'},async t=>{
  const root=mkdtempSync(join(realpathSync(tmpdir()),'uniai-command-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const dir=join(root,'候选目录')
  mkdirSync(dir)
  writeFileSync(join(root,'旁侧样本'),'private synthetic fixture')
  writeFileSync(join(dir,'确认.txt'),'读取成功\n')
  const engine=new CodexExecutor(root)
  assert.equal(engine.readCandidate(dir,'确认.txt'),'读取成功\n')
  const invoke=argv=>checkedCommand(engine,dir,argv)
  assert.equal(await invoke(['/bin/cat','--','./确认.txt']),'读取成功\n')
  await assert.rejects(invoke(['/bin/cat','--','../旁侧样本']),/Operation not permitted|Permission denied/)
  await assert.rejects(invoke(['/usr/bin/touch','./不能写入']),/Operation not permitted|Permission denied|Read-only file system/)
  assert.throws(()=>engine.readCandidate(dir,'../旁侧样本'))
  assert.equal(engine.env.CODEX_HOME,join(engine.home,'config'))
  assert.equal(engine.env.CODEX_SQLITE_HOME,join(engine.home,'sqlite'))
  assert.equal(engine.env.SQLITE_HOME,engine.env.CODEX_SQLITE_HOME)
  assert.ok(!existsSync(join(dir,'不能写入')))
  assert.ok(!existsSync(join(engine.config,'auth.json')))
  assert.ok(!existsSync(join(engine.config,'sessions')))
  t.diagnostic(engine.version+' · command/exec, restricted read-only profile · no turn')
})
