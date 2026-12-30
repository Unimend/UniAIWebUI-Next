import test from 'node:test'
import assert from 'node:assert/strict'
import {copyFileSync,linkSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,renameSync,
  rmSync,symlinkSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {pathToFileURL} from 'node:url'
import {directory,ROOT,RUNTIME} from '../../src/common.js'
import {codexVersion,codexDigest,codexTarget,managedCodex,verifyPayload} from '../../src/managed-codex.js'
import {checkWorker,configureWorker,configureRules,initWorker} from '../../src/executor/codex-home.js'

const supported=process.platform+'-'+process.arch===codexTarget
function fixture(t) {
  const base=mkdtempSync(join(realpathSync(tmpdir()),'uniai-managed-'))
  t.after(()=>rmSync(base,{recursive:true,force:true}))
  return base
}

test('封装锁定完整的五个官方文件，仅选择本项目组件',()=>{
  const bundle=join(RUNTIME,'codex',codexTarget,'CodexCLI.app')
  assert.deepEqual(verifyPayload(bundle),{version:codexVersion,target:'darwin-arm64',files:5,sha256:codexDigest})
  if (supported) {
    assert.equal(managedCodex('/invalid'),join(bundle,'Contents','MacOS','codex'))
    assert.equal(realpathSync(managedCodex()),managedCodex())
  } else assert.throws(()=>managedCodex())
})

test('空发行目录与残缺、替换、链接的组件拒绝使用，不回落到其他安装',async t=>{
  const base=fixture(t)
  const src=join(base,'UniAIWebUI-Next','src')
  mkdirSync(src,{recursive:true})
  for (const file of ['common.js','managed-codex.js']) copyFileSync(join(ROOT,'src',file),join(src,file))
  writeFileSync(join(base,'package.json'),'{"type":"module"}')
  const isolated=await import(pathToFileURL(join(src,'managed-codex.js')).href)
  const bundle=join(base,'UniAI-Runtime','codex',codexTarget,'CodexCLI.app')
  const check=()=>{assert.throws(()=>isolated.managedCodex());assert.throws(()=>verifyPayload(bundle),/不完整/)}
  check()
  const contents=join(bundle,'Contents')
  for (const dir of ['MacOS','_CodeSignature']) mkdirSync(join(contents,dir),{recursive:true})
  const file=join(contents,'MacOS','codex')
  for (const name of ['CodeResources','Info.plist','embedded.provisionprofile','_CodeSignature/CodeResources'])
    writeFileSync(join(contents,name),'synthetic')
  check()
  writeFileSync(file,'synthetic',{mode:0o700})
  check()
  const other=join(base,'other')
  renameSync(file,other)
  linkSync(other,file)
  check()
  renameSync(file,join(base,'second'))
  symlinkSync(other,file)
  check()
  const link=join(base,'alias')
  symlinkSync(bundle,link)
  assert.throws(()=>verifyPayload(link))
})

test('执行器只接受已绑定程序、私有环境及原始配置和策略',{skip:!supported},t=>{
  const base=fixture(t)
  const make=()=>{
    const engine={base,baseId:directory(base),cli:managedCodex()}
    initWorker(engine)
    configureRules(engine,'test-only')
    checkWorker(engine)
    return engine
  }
  const engine=make()
  assert.ok(Object.isFrozen(engine.env))
  assert.equal(engine.env.SQLITE_HOME,engine.env.CODEX_SQLITE_HOME)
  engine.cli='/invalid'
  assert.throws(()=>checkWorker(engine))
  const changed=make()
  changed.env={...changed.env}
  assert.throws(()=>checkWorker(changed))
  const rule=make()
  rule.rules=changed.rules
  assert.throws(()=>checkWorker(rule))
  const tampered=make()
  writeFileSync(join(tampered.config,'config.toml'),'synthetic')
  assert.throws(()=>checkWorker(tampered))
  const shared=make()
  const outside=join(base,'test-sentinel')
  linkSync(join(shared.config,'config.toml'),outside)
  const original=readFileSync(outside)
  assert.throws(()=>configureWorker(shared,['new']))
  assert.deepEqual(readFileSync(outside),original)
})
