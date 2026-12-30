import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, statSync, writeFileSync, readFileSync, readdirSync, renameSync, chmodSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { sha } from '../src/common.js'
import { Offline } from '../src/clients/offline.js'
import { Scheduler } from '../src/runtime/scheduler.js'
import { Store } from '../src/runtime/store.js'
import { audit } from '../src/runtime/audit.js'
import { decide, submit, reconcile, remember } from '../src/executor/commit.js'
import { sample } from './helpers.js'

test('six isolated turns, same author on return, same reviewer and only one changed fragment', async t => {
  const { run, workflow, target } = sample(t)
  const revision = await workflow.prepare()
  assert.equal(existsSync(target), false)
  assert.deepEqual(run.events().filter(e => e.kind === 'review').map(e => e.verdict), ['return', 'pass'])
  assert.equal(new Set(run.events().filter(e => e.kind === 'session').map(e => e.session)).size, 3)
  const first = readFileSync(join(run.version(1), 'index.html'), 'utf8')
  assert.equal(sha(first.replace('#schedule-v0', '#schedule')), revision)
  assert.throws(() => remember(run, 'premature'))
  decide(run, revision, true)
  assert.equal(submit(run, revision), 'verified')
  await workflow.finish()
  assert.equal(audit(run).tokens, null)
  assert.match(readFileSync(join(run.path, 'STATE.md'), 'utf8'), new RegExp(revision))
  const calls = run.events().filter(e => e.kind === 'reply')
  assert.deepEqual(calls.map(e => e.role), ['manager','developer','reviewer','developer','reviewer','manager'])
  assert.equal(calls[1].session, calls[3].session)
  assert.equal(calls[2].session, calls[4].session)
  assert.ok(calls.every(e => e.tokens === null && e.ms >= 0))
  await assert.rejects(workflow.ask('manager', 'close', {}, 'T05'), /上限/)
})

test('replayed or stale evidence cannot be substituted between approval and T05', async t => {
  const { run, workflow, target } = sample(t)
  const rev = await workflow.prepare()
  decide(run, rev, true)
  run.record('accepted', { ...run.last('accepted'), attempt: 1 })
  assert.throws(() => submit(run, rev), /回执/)
  assert.equal(existsSync(target), false)
})

test('a competing writer cannot acquire the runtime lock', async t => {
  const { run, workflow, dir, store, target } = sample(t)
  const rev = await workflow.prepare()
  decide(run, rev, true)
  const other = new Store(dir)
  t.after(() => other.close())
  other.db.exec('PRAGMA busy_timeout = 10')
  store.locked(() => assert.throws(() => submit(other.open(run.id), rev), /locked/))
  assert.equal(existsSync(target), false)
  assert.equal(submit(run, rev), 'verified')
})

test('missing or refused approval cannot be bypassed', async t => {
  const { run, workflow } = sample(t)
  const rev = await workflow.prepare()
  assert.throws(() => submit(run, rev), /授权/)
  assert.throws(() => decide(run, 'different', true), /版本/)
  decide(run, rev, false)
  assert.throws(() => decide(run, rev, true), /结束/)
  assert.throws(() => submit(run, rev), /拒绝/)
  assert.deepEqual(readdirSync(run.sample), [])
})

for (const failure of ['changed target', 'changed revision', 'old session', 'old epoch', 'symlink target']) {
  test('T05 blocks ' + failure, async t => {
    const { run, workflow, target, store } = sample(t)
    const rev = await workflow.prepare()
    decide(run, rev, true)
    if (failure === 'changed target') writeFileSync(target, 'other')
    if (failure === 'changed revision') {
      const path = join(run.version(2), 'index.html')
      chmodSync(path, 0o600)
      writeFileSync(path, 'other')
    }
    if (failure === 'old epoch') store.db.exec('UPDATE runs SET epoch=2')
    if (failure === 'old session') store.db.exec("UPDATE runs SET manager='another'")
    if (failure === 'symlink target') {
      renameSync(run.sample, run.sample + '.bak')
      symlinkSync(run.sample + '.bak', run.sample)
    }
    assert.throws(() => submit(run, rev), /已变|链接/)
    assert.equal(run.last('intent'), undefined)
    if (failure === 'changed target') assert.equal(readFileSync(target,'utf8'), 'other')
    else assert.equal(existsSync(target), false)
  })
}

test('idempotent replay from a second runtime, sequence replay and no duplicate events', async t => {
  const { dir, run, workflow, target } = sample(t)
  const rev = await workflow.prepare()
  decide(run, rev, true)
  submit(run, rev)
  const ino = statSync(target).ino
  const store = new Store(dir)
  t.after(() => store.close())
  const other = store.open(run.id)
  assert.equal(submit(other, rev), 'duplicate')
  assert.equal(statSync(target).ino, ino)
  assert.equal(run.events().filter(e => e.kind === 'verified').length, 1)
  assert.deepEqual(other.events(5), run.events().filter(e => e.seq > 5))
})

test('crash after publication leaves durable pending intent, cannot retry until verified', async t => {
  const { dir, run, workflow, target } = sample(t)
  const rev = await workflow.prepare()
  decide(run, rev, true)
  assert.throws(() => submit(run, rev, { afterLink() { throw new Error('simulated crash') } }), /simulated/)
  const ino = statSync(target).ino
  const store = new Store(dir)
  t.after(() => store.close())
  const other = store.open(run.id)
  assert.throws(() => submit(other, rev), /禁止重发/)
  assert.equal(other.last('verified'), undefined)
  assert.equal(reconcile(other), rev)
  assert.equal(submit(other, rev), 'duplicate')
  assert.equal(statSync(target).ino, ino)
  assert.equal(other.last('verified').recovered, true)
})

test('same bytes from a different writer are not proof of our operation', async t => {
  const { run, workflow, target } = sample(t)
  const rev = await workflow.prepare()
  decide(run, rev, true)
  assert.throws(() => submit(run, rev, { afterLink() { throw new Error('simulated crash') } }))
  renameSync(target, target + '.bak')
  writeFileSync(target, readFileSync(target + '.bak'))
  assert.throws(() => reconcile(run), /禁止重发/)
  assert.throws(() => submit(run, rev), /禁止重发/)
})

test('missing, stale and duplicate evidence cannot unlock T04', t => {
  const { run } = sample(t)
  const q = new Scheduler(run)
  const ticket = q.issue('T01','A','base')
  assert.throws(() => q.issue('T01','A','base'))
  for (const field of Object.keys(ticket)) assert.throws(() => q.accept({ ...ticket, [field]: 'stale' }, 'evidence'))
  assert.throws(() => q.accept(ticket, ''))
  q.accept(ticket,'ok')
  assert.throws(() => q.accept(ticket,'ok'))
  assert.throws(() => q.issue('T04','B','base'), /T02/)
  q.accept(q.issue('T02','runtime','base'), 'empty')
  q.accept(q.issue('T03','A','base'), 'version 2')
  assert.throws(() => q.issue('T04','B',sha('version 1')), /版本/)
})

test('a premature pass on the broken link fails closed', async t => {
  class Wrong extends Offline {
    async prompt(...args) {
      if (args[2] === 'review') return { text: '{"summary":"OK","verdict":"pass"}' }
      return super.prompt(...args)
    }
  }
  const { run, workflow } = sample(t, new Wrong())
  await assert.rejects(workflow.prepare(), /待核实/)
  assert.equal(run.last('proposal'), undefined)
  assert.deepEqual(readdirSync(run.sample), [])
})
