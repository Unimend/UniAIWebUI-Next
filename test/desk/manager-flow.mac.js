import test from 'node:test'
import assert from 'node:assert/strict'
import {timerCase} from './timer-case.js'

test('真实 Mac 隔离副本、WebKit 与工程写回 · 管家在同一条指令中集成、指定验收和通过后送审',async t=>{
  const {b}=await timerCase(t,{native:true})
  assert.ok(b.afterPass)
  assert.ok(b.proposal.checks.every(c=>c.via==='Codex · command/exec'))
  const screens=b.tools[0].metrics
  assert.deepEqual(screens.map(s=>[s.width,s.passed,s.errors,s.fault]),[[1280,3,0,0],[390,3,0,0]])
  t.diagnostic(JSON.stringify(screens))
})
