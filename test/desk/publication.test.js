import test from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, existsSync, linkSync, mkdirSync, readFileSync, readdirSync,
  renameSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Ledger, uuid } from '../../src/desk/ledger.js'
import { checkPaths, listFolder, readText, relativeName } from '../../src/executor/files.js'
import { authorize, publish, reconcilePublication } from '../../src/executor/publish.js'
import { Workspace } from '../../src/executor/workspace.js'
import { desk } from './fixtures.js'

// Real Runtime, SQLite, sparse copies, review and T05. Only the client and
// command sandbox are fakes. The separate Mac suite exercises that sandbox.
function scenario(t, files, extra = []) {
  const d = desk(t, ({step}) => {
    if (step === 'manager') return { action:'plan', tasks:[
      {id:'dev', role:'开发', brief:'准备文件变化', kind:'write', paths:extra}
    ] }
    if (step === 'write') return {summary:'准备完成', files}
    if (step === 'review') return {summary:'检查通过', verdict:'pass'}
    if (step === 'close') return {answer:'核验完成', memory:'本轮写入已核验'}
  })
  const path = name => join(d.path,name)
  const draft = async (root = d.path) => {
    const { thread } = d.command('open',{path:root,client:'alpha'})
    const b = await d.send(thread,'处理本批临时文件')
    assert.equal(b.state,'approval',b.error)
    return b
  }
  const approve = (b,key = uuid()) => d.store.command(key,{op:'approve',batch:b.id},() => {
    authorize(d.store,d.store.batch(b.id),d.store.thread(b.thread),b.proposal.revision,key)
    return {batch:b.id}
  })
  const locks = () => d.store.rows('SELECT * FROM resource_locks')
  return {d,path,draft,approve,locks}
}

test('T05 publishes multiple additions, a local edit and a deletion once, preserving modes',async t => {
  const {d,path,draft,approve,locks} = scenario(t,[
    {path:'src/a.txt',text:'one'}, {path:'src/b.txt',text:''},
    {path:'script.js',edits:[{from:'first', to:'last'}]}, {path:'old.txt',op:'delete'}
  ])
  writeFileSync(path('script.js'),'// first\n')
  chmodSync(path('script.js'),0o750)
  writeFileSync(path('old.txt'),'original')
  const b = await draft()
  assert.deepEqual(readdirSync(d.path).sort(),['old.txt','script.js'])
  const key = uuid()
  approve(b,key)
  assert.ok(locks().length)
  assert.equal(approve(b,key).replay,true)
  assert.throws(() => approve(b))
  const result = publish(d.store,b.id)
  assert.equal(result.state,'closing',result.error)
  assert.equal(result.verified.count,4)
  assert.equal(locks().length,0)
  assert.equal(readFileSync(path('src/a.txt'),'utf8'),'one')
  assert.equal(readFileSync(path('src/b.txt'),'utf8'),'')
  assert.equal(readFileSync(path('script.js'),'utf8'),'// last\n')
  assert.equal(statSync(path('script.js')).mode & 0o777,0o750)
  assert.deepEqual(readdirSync(d.path).sort(),['script.js','src'])
  const inode = statSync(path('script.js')).ino
  assert.equal(publish(d.store,b.id).verified.count,4)
  assert.equal(statSync(path('script.js')).ino,inode)
})

test('T05 rejects a stale directory even when its reviewed target did not exist',async t => {
  const {d,path,draft,approve,locks} = scenario(t,[{path:'docs/readme.txt',text:'new'}])
  mkdirSync(path('docs'))
  const b = await draft()
  renameSync(path('docs'),path('archived'))
  mkdirSync(path('docs'))
  assert.throws(() => approve(b))
  assert.equal(locks().length,0)
  assert.equal(d.store.publication(b.id),undefined)
  assert.deepEqual(readdirSync(path('docs')),[])
})

test('T05 rejects stale reviews, role bindings, source text, missing checks and altered candidates',async t => {
  const {d,path,draft,approve,locks} = scenario(t,[
    {path:'a.txt',text:'A'},{path:'b.txt',text:'B'}
  ],['input.txt'])
  writeFileSync(path('input.txt'),'original')
  const b = await draft()
  assert.throws(() => approve({...b,proposal:{revision:'wrong'}}))
  for (const change of [
    x => { x.tasks[0].receipt += ' changed' },
    x => { x.reviewer.input = 'stale' },
    x => { x.proposal.checks[1] = x.proposal.checks[0] },
    x => { x.tasks[0].kind = 'read' },
    x => { x.notes.push({status:'uncertain'}) }
  ]) {
    const bad = structuredClone(b)
    change(bad)
    d.store.save(bad,'fault')
    assert.throws(() => approve(b))
  }
  d.store.save(b,'restored')
  const actor = b.id + '/review'
  const session = d.store.session(b.thread,actor,b.reviewer.client)
  d.store.bind(b.thread,actor,b.reviewer.client,{id:uuid()})
  assert.throws(() => approve(b))
  d.store.bind(b.thread,actor,b.reviewer.client,session)
  writeFileSync(path('input.txt'),'changed externally')
  assert.throws(() => approve(b))
  writeFileSync(path('input.txt'),'original')
  const ws = new Workspace(d.store.root,d.store.thread(b.thread),b)
  const frozen = join(ws.revision(b.proposal.number),'a.txt')
  chmodSync(frozen,0o600)
  writeFileSync(frozen,'changed')
  assert.throws(() => approve(b))
  assert.equal(locks().length,0)
  assert.deepEqual(readdirSync(d.path),['input.txt'])
})

test('T05 prevents stale or tampered authorizations from writing',async t => {
  for (const fault of ['permission','epoch','lock','decision','intent']) await t.test(fault,async t => {
    const {d,path,draft,approve,locks} = scenario(t,[{path:'a.txt',text:'new'}])
    const b = await draft()
    approve(b)
    const row = d.store.publication(b.id)
    const thread = d.store.thread(b.thread)
    if (fault === 'epoch') d.store.saveThread({...thread,epoch:thread.epoch+1})
    if (fault === 'permission') d.store.saveThread({...thread,permission:'read'})
    if (fault === 'lock') d.store.exec('DELETE FROM resource_locks WHERE batch=?',b.id)
    if (fault === 'decision') d.store.save({...d.store.batch(b.id),decision:null},'fault')
    if (fault === 'intent') {
      row.files = []
      d.store.publishState(row)
    }
    const result = publish(d.store,b.id)
    assert.equal(result.state,'conflict')
    assert.equal(locks().length,0)
    assert.equal(existsSync(path('a.txt')),false)
  })
})

test('T05 requires a fresh authority check for each file and never replays a partial commit',async t => {
  const {d,path,draft,approve,locks} = scenario(t,[
    {path:'a.txt',text:'new'},{path:'b.txt',text:'also new'}
  ])
  const b = await draft()
  approve(b)
  const result = publish(d.store,b.id,{afterFile(_f,i) {
    if (i === 0) {
      assert.throws(() => publish(d.store,b.id))
      const thread = d.store.thread(b.thread)
      d.store.saveThread({...thread,epoch:thread.epoch+1})
    }
  }})
  assert.equal(result.state,'uncertain')
  const inode = statSync(path('a.txt')).ino
  assert.equal(existsSync(path('b.txt')),false)
  assert.throws(() => publish(d.store,b.id))
  await d.restart()
  const observed = reconcilePublication(d.store,b.id)
  assert.deepEqual(observed.observed.map(r=>r.state),['verified','unchanged'])
  assert.equal(observed.state,'uncertain')
  assert.equal(statSync(path('a.txt')).ino,inode)
  assert.ok(locks().length)
  assert.equal(existsSync(path('b.txt')),false)
})

test('T05 recovers the exact deletion after a lost receipt and cleans its parked file',async t => {
  const {d,path,draft,approve,locks} = scenario(t,[{path:'old.txt',op:'delete'}])
  writeFileSync(path('old.txt'),'original')
  const b = await draft()
  approve(b)
  const r = publish(d.store,b.id,{afterFile() { throw new Error('receipt lost') }})
  assert.equal(r.state,'uncertain')
  assert.equal(existsSync(path('old.txt')),false)
  await d.restart()
  d.command('reconcile',{thread:b.thread,batch:b.id})
  assert.equal(d.store.batch(b.id).state,'memory-pending')
  assert.deepEqual(readdirSync(d.path),[])
  assert.equal(locks().length,0)
  const ws = new Workspace(d.store.root,d.store.thread(b.thread),b)
  assert.equal(readText(ws.base,'old.txt').text,'original')
})

test('T05 detects external replacement with identical bytes or changed permissions after a lost receipt',async t => {
  for (const fault of ['identity','mode']) await t.test(fault,async t => {
    const {d,path,draft,approve,locks} = scenario(t,[{path:'a.txt',text:'new'}])
    const b = await draft()
    approve(b)
    const r = publish(d.store,b.id,{afterFile() {
      if (fault === 'mode') chmodSync(path('a.txt'),0o600)
      else {
        renameSync(path('a.txt'),path('replaced'))
        writeFileSync(path('a.txt'),'new')
      }
      throw new Error('receipt lost')
    }})
    assert.equal(r.state,'uncertain')
    const outcome = reconcilePublication(d.store,b.id)
    assert.equal(outcome.state,'uncertain')
    assert.equal(outcome.observed[0].state,'conflict')
    assert.ok(locks().length)
    assert.equal(readFileSync(path('a.txt'),'utf8'),'new')
  })
})

test('T05 guards a nested project after creation of a previously missing parent',async t => {
  const files = [{path:'sub/docs/a.txt',text:'A'},{path:'sub/docs/b.txt',text:'B'}]
  const {d,path,draft,approve} = scenario(t,files)
  mkdirSync(path('sub'))
  const b = await draft()
  approve(b)
  const result = publish(d.store,b.id,{afterFile(){throw new Error('interrupted')}})
  assert.equal(result.state,'uncertain')
  files.splice(0,2,{path:'docs/b.txt',text:'other'})
  const nested = await draft(path('sub'))
  assert.throws(() => approve(nested),/同一资源/)
  assert.equal(existsSync(path('sub/docs/b.txt')),false)
})

test('T05 losing a publication race cannot release the winner’s locks or overwrite its receipt',async t => {
  const {d,path,draft,approve,locks} = scenario(t,[{path:'a.txt',text:'winner'}])
  const b = await draft()
  approve(b)
  const competitor = new Ledger(d.store.root)
  const firstLock = d.store.lock.bind(d.store)
  // A second SQLite connection wins immediately before the first BEGIN.
  d.store.lock = fn => {
    d.store.lock = firstLock
    try {
      const winner = publish(competitor,b.id,{afterFile(){ throw new Error('lost') }})
      assert.equal(winner.state,'uncertain')
    } finally { competitor.close() }
    return firstLock(fn)
  }
  assert.throws(() => publish(d.store,b.id),/禁止重复执行/)
  assert.equal(d.store.batch(b.id).state,'uncertain')
  assert.ok(locks().length)
  const inode = statSync(path('a.txt')).ino
  assert.equal(reconcilePublication(d.store,b.id).state,'closing')
  assert.equal(statSync(path('a.txt')).ino,inode)
  assert.equal(locks().length,0)
})

test('T05 restart before the first move reconciles unchanged without a second attempt',async t => {
  const {d,path,draft,approve,locks} = scenario(t,[{path:'target.txt',text:'proposed'}])
  writeFileSync(path('target.txt'),'initial')
  const b = await draft()
  approve(b)
  const original = d.store.lock.bind(d.store)
  d.store.lock = fn => {
    const result = original(fn)
    if (d.store.publication(b.id).files[0].stage) {
      d.store.lock = original
      throw new Error('interrupted after staging')
    }
    return result
  }
  assert.equal(publish(d.store,b.id).state,'uncertain')
  await d.restart()
  assert.equal(reconcilePublication(d.store,b.id).state,'conflict')
  assert.equal(readFileSync(path('target.txt'),'utf8'),'initial')
  assert.deepEqual(readdirSync(d.path),['target.txt'])
  assert.equal(locks().length,0)
  assert.throws(() => publish(d.store,b.id))
})

test('T05 blocks a late symlink or hard link before committing any reviewed changes',async t => {
  for (const method of [symlinkSync,linkSync]) await t.test(method.name,async t => {
    const {d,path,draft,approve,locks} = scenario(t,[{path:'a.txt',text:'A'},{path:'b.txt',text:'B'}])
    writeFileSync(path('source.txt'),'untouched')
    const b = await draft()
    approve(b)
    method(path('source.txt'),path('b.txt'))
    assert.equal(publish(d.store,b.id).state,'conflict')
    assert.equal(readFileSync(path('source.txt'),'utf8'),'untouched')
    assert.equal(existsSync(path('a.txt')),false)
    assert.equal(locks().length,0)
  })
})

test('T05 keeps unknown staging files intact and refuses to infer ownership from a filename',async t => {
  const {d,path,draft,approve,locks} = scenario(t,[{path:'a.txt',text:'A'}])
  const b = await draft()
  approve(b)
  const foreign = path('.uniai-' + b.id + '-0.tmp')
  writeFileSync(foreign,'other process')
  assert.equal(publish(d.store,b.id).state,'uncertain')
  const result = reconcilePublication(d.store,b.id)
  assert.equal(result.state,'uncertain')
  assert.equal(result.observed[0].state,'conflict')
  assert.equal(readFileSync(foreign,'utf8'),'other process')
  assert.equal(existsSync(path('a.txt')),false)
  assert.ok(locks().length)
})

test('T05 excludes a concurrent file request that would be a parent of the first target',async t => {
  const files = [{path:'sub/docs/a.txt',text:'A'}]
  const {path,draft,approve} = scenario(t,files)
  mkdirSync(path('sub'))
  const b = await draft()
  approve(b)
  files.splice(0,1,{path:'docs',text:'file instead of folder'})
  const nested = await draft(path('sub'))
  assert.throws(() => approve(nested),/同一资源/)
  assert.equal(existsSync(path('sub/docs')),false)
})

test('T05 stops later files if a reviewed dependency changes after the first move',async t => {
  const {d,path,draft,approve,locks} = scenario(t,[
    {path:'a.txt',text:'A'}, {path:'b.txt',text:'B'}
  ],['dependency.txt'])
  writeFileSync(path('dependency.txt'),'reviewed')
  const b = await draft()
  approve(b)
  const r = publish(d.store,b.id,{afterFile(_f,i) {
    if (!i) writeFileSync(path('dependency.txt'),'external change')
  }})
  assert.equal(r.state,'uncertain')
  assert.equal(existsSync(path('b.txt')),false)
  assert.equal(readFileSync(path('dependency.txt'),'utf8'),'external change')
  assert.ok(locks().length)
})

test('sparse copies reject links, aliases, malformed names and directory traversal before creating folders',async t => {
  const {d,path} = scenario(t,[])
  writeFileSync(path('plain.txt'),'private')
  linkSync(path('plain.txt'),path('alias.txt'))
  symlinkSync(path('plain.txt'),path('link.txt'))
  const thread = d.store.thread(d.project())
  assert.throws(() => readText(d.path,'alias.txt'))
  assert.throws(() => readText(d.path,'link.txt'))
  assert.deepEqual(listFolder(thread),[])
  for (const name of ['../out','a/../b','/root','.env','a\\b','a\nb','x\ud800.txt','Library/Caches/a']) {
    assert.throws(() => relativeName(name),name)
  }
  assert.throws(() => checkPaths(['a','A/b.txt']))
  assert.throws(() => checkPaths(['café.txt','cafe\u0301.txt']))
  symlinkSync(d.path,join(d.store.root,'artifacts'))
  assert.throws(() => new Workspace(d.store.root,thread,{id:'batch'}))
  assert.equal(existsSync(path('batch')),false)
})
