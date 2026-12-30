import test from 'node:test'
import assert from 'node:assert/strict'
import {lstatSync,readdirSync,writeFileSync,readFileSync} from 'node:fs'
import {isAbsolute,join,sep} from 'node:path'
import {DESK,ROOT} from '../../src/common.js'
import {binary,installation} from '../../src/native-paths.js'
import {clientOptions,clients,launch,openOfficial} from '../../src/providers/official.js'
import {createNativeRoot,bindNativeRoot,resumeNativeRoot,ownsNativeSession,nativeInvocation,
  sandboxProfile} from '../../src/providers/native-isolation.js'
import {fixture,blocked} from './provider-isolation-fixture.js'

test('Only offline operation remains available, even with an injected path or an old session',async t=>{
  const {root}=fixture(t)
  assert.deepEqual(clients().filter(x=>x.available).map(x=>x.id),['local'])
  for (const client of ['codex','gemini','grok','constructor','other']) {
    assert.equal(binary(client),null)
    assert.equal(installation(client).path,null)
    const result=await clientOptions(client,root)
    assert.equal(result.status,'unavailable')
    assert.deepEqual(result.models,[])
    assert.throws(()=>launch(client,root,{home:root,discovery:true}),blocked)
    await assert.rejects(openOfficial(client,root,{id:'foreign'},{id:'project-1'}),blocked)
  }
  assert.match((await clientOptions('codex',root)).detail,/GPT 已停用/)
  assert.deepEqual(readdirSync(root),[])
})

test('Every client, project, role and fresh session has a different private root and an empty initial HOME',t=>{
  const scope=fixture(t)
  const roots=new Set()
  for (const overrides of [{},{},{client:'grok'},{client:'codex'},{project:'project-2'},
    {role:'batch/A'},{role:'batch/report'},{role:'batch/summary/1'}]) {
    const handle=createNativeRoot({...scope,...overrides})
    assert.equal(Object.isFrozen(handle),true)
    assert.ok(handle.root.startsWith(scope.root+sep))
    for (const path of [handle.root,handle.home,handle.tmp,handle.cwd,handle.config,handle.sqlite,handle.xdg]) {
      assert.ok(isAbsolute(path))
      assert.equal(lstatSync(path).mode&0o777,0o700)
      assert.ok(!roots.has(path))
      roots.add(path)
    }
    for (const path of [handle.home,handle.tmp,handle.cwd,handle.config,handle.sqlite]) assert.deepEqual(readdirSync(path),[])
    assert.ok(!handle.root.includes('project-1'))
    writeFileSync(join(handle.home,'sample'),'only this role')
  }
})

test('The offline environment and sandbox are derived only from a verified root handle',t=>{
  const scope=fixture(t)
  const handle=createNativeRoot(scope)
  const {cwd,env}=nativeInvocation(handle)
  assert.equal(cwd,handle.cwd)
  assert.equal(env.HOME,handle.home)
  assert.equal(env.CFFIXED_USER_HOME,handle.home)
  assert.equal(env.TMPDIR,handle.tmp)
  for (const [key,value] of Object.entries(env)) {
    assert.ok(!/PATH|TOKEN|AUTH|KEY|PROXY|SHELL/.test(key))
    if (key!=='LANG') assert.ok(value.startsWith(handle.root+sep))
  }
  const profile=sandboxProfile(handle)
  for (const operation of ['default','network*','mach-lookup','process-fork'])
    assert.ok(profile.includes('(deny '+operation+')'))
  assert.ok(!/allow process-exec|security|Keychain|claims|binding/.test(profile))
  assert.throws(()=>nativeInvocation({...handle}),blocked)
  assert.throws(()=>sandboxProfile(handle.root),blocked)
  assert.throws(()=>bindNativeRoot({...handle},'fake'),blocked)
})

test('Codex has separate empty client and SQLite homes. XDG and Grok roots belong only to their own role',t=>{
  const scope=fixture(t)
  for (const client of ['codex','gemini','grok']) {
    const handle=createNativeRoot({...scope,client})
    const {env}=nativeInvocation(handle)
    const xdg=Object.entries(env).filter(([name])=>name.startsWith('XDG_')).map(([,path])=>path)
    assert.equal(new Set(xdg).size,5)
    for (const path of xdg) {
      assert.ok(path.startsWith(handle.xdg+sep))
      assert.deepEqual(readdirSync(path),[])
    }
    assert.equal(env.GROK_HOME,client==='grok'?handle.config:undefined)
    assert.equal(env.CODEX_HOME,client==='codex'?handle.config:undefined)
    assert.equal(env.CODEX_SQLITE_HOME,client==='codex'?handle.sqlite:undefined)
    assert.equal(env.SQLITE_HOME,env.CODEX_SQLITE_HOME)
    assert.equal(new Set([handle.home,handle.config,handle.sqlite,handle.xdg]).size,4)
    assert.deepEqual(readdirSync(handle.home),[])
  }
})

test('A registered ID survives restart only with the same local owner and an intact native root',t=>{
  const scope=fixture(t)
  const handle=createNativeRoot(scope)
  const id='opaque/native/session'
  writeFileSync(join(handle.home,'marker'),'A')
  const previous={id,nativeProof:bindNativeRoot(handle,id)}
  const again=resumeNativeRoot(scope,structuredClone(previous))
  assert.deepEqual(again,handle)
  assert.equal(readFileSync(join(again.home,'marker'),'utf8'),'A')
  assert.equal(bindNativeRoot(again,id),previous.nativeProof)
  assert.equal(ownsNativeSession(scope,previous),true)
  assert.throws(()=>bindNativeRoot(again,'another'),blocked)
  assert.throws(()=>bindNativeRoot(createNativeRoot({...scope,role:'batch/B'}),id),blocked)
  assert.equal(ownsNativeSession(scope,previous),true)
  for (const changed of [{role:'batch/B'},{project:'other'},{client:'grok'},{root:fixture(t).root}])
    assert.equal(ownsNativeSession({...scope,...changed},previous),false)
  for (const changed of [{id:'another'},{invalid:true},{nativeProof:null},{nativeProof:previous.nativeProof+'0'}])
    assert.equal(ownsNativeSession(scope,{...previous,...changed}),false)
})

test('No fallback or directory creation with an old database, ambiguous zone or untrusted location',t=>{
  const scope=fixture(t)
  const old={id:'foreign',model:'legacy'}
  assert.throws(()=>resumeNativeRoot(scope,old),blocked)
  assert.equal(ownsNativeSession(scope,old),false)
  for (const changed of [{zone:'live'},{zone:undefined},{client:'../guest'},{role:''},{project:null},
    {root:ROOT},{root:DESK},{zone:'live',client:'other',root:DESK},
    {root:scope.root+'/../ledger'}])
    assert.throws(()=>createNativeRoot({...scope,...changed}),blocked)
  assert.deepEqual(readdirSync(scope.root),[])
})
