import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, renameSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Runtime } from '../../src/desk/runtime.js'
import { readText, storeCopy } from '../../src/executor/files.js'
import { LocalSession } from '../../src/providers/local.js'

// Keep the real ledger, scheduler, candidate store and publication code.
// Only the native client and command sandbox are replaced in this suite.
class TestEngine {
  materialize(dir, name, text) { storeCopy(dir, name, text) }
  readCandidate(dir, name) { return readText(dir, name).text }
  readRevision(dir, files) { return new Map(files.map(f=>[f.name,this.readCandidate(dir,f.name)])) }
  checkSyntax() { return '离线替身未执行语法检查' }
}

export function barrier() {
  const reached = Promise.withResolvers()
  const release = Promise.withResolvers()
  return {
    reached: reached.promise,
    release: release.resolve,
    async hold(signal) {
      reached.resolve()
      signal.throwIfAborted()
      const aborted = Promise.withResolvers()
      const stop = () => aborted.reject(signal.reason)
      signal.addEventListener('abort', stop, { once:true })
      try { await Promise.race([release.promise, aborted.promise]) }
      finally { signal.removeEventListener('abort', stop) }
    }
  }
}

export function desk(t, reply, { steer, opened, archive=false } = {}) {
  const base = mkdtempSync(join(realpathSync(tmpdir()),'uniai-flow-'))
  const path = join(base,'临时工程')
  mkdirSync(path)
  const calls = []
  const steers = []
  const config = {
    root:join(base,'runtime'),
    practice:join(base,'practice'),
    archive,
    Engine:TestEngine,
    catalog:() => ['alpha','beta','local'].map(id => ({id,available:true})),
    open(client, root, previous, project, _signal, profile) {
      const local = client === 'local' ? new LocalSession(previous, 0) : null
      const id = local?.id ?? previous?.id ?? randomUUID()
      opened?.({id, client, root, previous, project:project?.id, profile})
      return {
        id, model:local?.model ?? 'mock-' + client,
        canSteer:() => local ? local.canSteer() : Boolean(steer),
        async steer(text) {
          steers.push({id,client,text})
          if (local) return local.steer(text)
          return steer(text)
        },
        async ask(input, options) {
          const { step, data, signal, onText } = options
          const call = { id, client, step, input, data:structuredClone(data) }
          calls.push(call)
          const result = await reply?.({ ...call, signal, onText })
          signal.throwIfAborted()
          if (local) return local.ask(input,options)
          if (result === undefined) throw new Error('未设置模拟回复 · ' + step)
          const text = typeof result === 'string' ? result : JSON.stringify(result)
          onText(text)
          return { text, tokens:client === 'alpha' ? 17 : null, cached:null }
        },
        close() { local?.close() }
      }
    }
  }
  let rt = new Runtime(config)
  t.after(async () => {
    try { await rt.close() }
    finally { rmSync(base,{recursive:true,force:true}) }
  })
  const command = (op, args = {}) => rt.command({ key:randomUUID(),op,...args })
  return {
    get rt() { return rt },
    get store() { return rt.store },
    calls, steers, path, command,
    project:(client = 'alpha') => command('open',{path,client}).thread,
    async send(thread,text,client = 'alpha') {
      const request={thread,text,client}
      const view=thread && rt.preview(request)
      if (view?.required) request.handoff={range:view.range,digest:view.digest}
      return rt.wait(command('send',request).batch)
    },
    async restartFromSnapshot() {
      // Save precisely the in-flight database state, before the worker can
      // perform its graceful shutdown. Never kill a process running a test.
      const file=join(config.root,'desk.sqlite'), snapshot=join(base,'inflight-'+randomUUID())
      rt.store.db.prepare('VACUUM INTO ?').run(snapshot)
      await rt.close()
      // Restore the in-flight ledger in its own disposable directory.
      // A second directory would represent another owner, not a restart.
      if (existsSync(file+'-wal')) throw new Error('临时账本没有完整关闭')
      renameSync(snapshot,file)
      rt = new Runtime(config)
    },
    async restart() {
      await rt.close()
      rt = new Runtime(config)
    }
  }
}
