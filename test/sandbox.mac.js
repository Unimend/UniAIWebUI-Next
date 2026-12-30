import test from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync } from 'node:fs'
import { CodexExecutor } from '../src/executor/codex.js'
import { decide, submit } from '../src/executor/commit.js'
import { sample } from './helpers.js'

test('macOS managed Codex CLI, no auth, real isolation and full offline workflow', async t => {
  const { run, workflow, executor } = sample(t, undefined, CodexExecutor)
  assert.equal(executor.probe().login, false)
  const rev = await workflow.prepare()
  assert.deepEqual(readdirSync(run.sample), [])
  decide(run, rev, true)
  assert.equal(submit(run, rev), 'verified')
  assert.equal(submit(run, rev), 'duplicate')
  await workflow.finish()
  assert.equal(executor.inspect(run.sample), true)
  assert.equal(run.last('closed').revision, rev)
})
