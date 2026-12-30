import { join } from 'node:path'
import { mkdtempSync, readFileSync, writeFileSync, rmSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { Store } from '../src/runtime/store.js'
import { Workflow } from '../src/runtime/workflow.js'
import { Offline } from '../src/clients/offline.js'

// Test-only filesystem double. Production has no fallback from Codex.
class Files {
  read(dir) { return readFileSync(join(dir, 'index.html'), 'utf8') }
  create(dir, text) { writeFileSync(join(dir, 'index.html'), text) }
  fix(dir, from, to) { this.create(dir, this.read(dir).replace(from, to)) }
  inspect(dir) { return this.read(dir).includes('href="#schedule"') }
}

export function sample(t, client = new Offline(), Engine = Files) {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'uniai-test-'))
  const store = new Store(dir)
  const run = store.create('offline')
  const executor = new Engine(run.priv)
  const workflow = new Workflow(run, client, executor)
  t.after(() => {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return { dir, store, run, workflow, executor, target: join(run.sample, 'index.html') }
}
