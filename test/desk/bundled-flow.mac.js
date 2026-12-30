import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

// The worker gets a blank process environment *before* importing the
// application. The worker instruments path and process arguments. Node 24's
// --permission prevents the real fsyncSync used by T05, even on allowed files.
test('Next 封装的官方 Codex CLI 在空白 HOME 跑通模拟 Gemini、真实检查、复审及两轮 T05', {
  skip:(process.platform !== 'darwin' || process.arch !== 'arm64') && '需要 Apple Silicon macOS', timeout:240000
},async t => {
  const worker = fileURLToPath(new URL('./bundled-flow.worker.mjs',import.meta.url))
  const cwd = mkdtempSync(join(realpathSync('/tmp'),'uniai-bundled-'))
  t.after(() => rmSync(cwd,{recursive:true,force:true}))
  const env = {LANG:'en_US.UTF-8',PATH:'/usr/bin:/bin'}
  for (const [key,name] of Object.entries({HOME:'home',TMPDIR:'tmp',XDG_CONFIG_HOME:'config',
    XDG_DATA_HOME:'data',XDG_CACHE_HOME:'cache',XDG_STATE_HOME:'state',XDG_RUNTIME_DIR:'xdg-runtime'})) {
    env[key] = join(cwd,name)
    mkdirSync(env[key],{mode:0o700})
  }
  env.CFFIXED_USER_HOME = env.HOME
  const {stdout} = await promisify(execFile)(process.execPath,[worker],{cwd,env,timeout:225000,signal:t.signal})
  const report = JSON.parse(stdout)
  assert.equal(report.version,'0.180.0-alpha.5.1')
  assert.equal(report.paths.denied,0)
  assert.ok(report.paths.read > 0 && report.paths.write > 0)
  assert.equal(report.verified.length,2)
  assert.notEqual(report.verified[0],report.verified[1])
  t.diagnostic('Gemini 仅模拟会话 · 空白 HOME · Next 官方 CLI ' + report.version + ' · 真实 Runtime 与 T05')
  t.diagnostic('实际执行及回执计数 ' + JSON.stringify(report.executions))
  t.diagnostic('Runtime 文件路径审计 ' + JSON.stringify(report.paths))
  t.diagnostic('两次核验版本 ' + report.verified.join(' → ') + ' · 拒绝和失败均未发布')
})
