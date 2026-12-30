import test from 'node:test'
import assert from 'node:assert/strict'
import {cpSync,mkdirSync,readFileSync,renameSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {createNativeRoot,bindNativeRoot,ownsNativeSession,nativeInvocation} from '../../src/providers/native-isolation.js'
import {fixture,blocked} from './provider-isolation-fixture.js'

test('Synthetic registration survives a fresh module instance but an unbound directory handle does not',async t=>{
  const scope=fixture(t)
  const root=createNativeRoot(scope)
  const previous={id:'synthetic',nativeProof:bindNativeRoot(root,'synthetic')}
  writeFileSync(join(root.home,'sample'),'owned')
  const fresh=await import('../../src/providers/native-isolation.js?synthetic-restart')
  assert.throws(()=>fresh.bindNativeRoot(root,'synthetic'),blocked)
  const reopened=fresh.resumeNativeRoot(scope,previous)
  assert.deepEqual(reopened,root)
  assert.equal(readFileSync(join(reopened.home,'sample'),'utf8'),'owned')
  assert.equal(fresh.bindNativeRoot(reopened,'synthetic'),previous.nativeProof)
  const other=fixture(t)
  cpSync(join(scope.root,'native'),join(other.root,'native'),{recursive:true})
  assert.equal(fresh.ownsNativeSession(other,previous),false)
})

test('An identically named replacement directory cannot inherit a synthetic binding',t=>{
  for (const part of ['home','tmp','cwd','root','config','sqlite','xdg']) {
    const scope=fixture(t)
    const handle=createNativeRoot(scope)
    const previous={id:'sample',nativeProof:bindNativeRoot(handle,'sample')}
    const path=handle[part]
    renameSync(path,path+'-original')
    if (part==='root') cpSync(path+'-original',path,{recursive:true})
    else mkdirSync(path,{mode:0o700})
    assert.equal(ownsNativeSession(scope,previous),false)
    assert.throws(()=>nativeInvocation(handle),blocked)
    assert.throws(()=>bindNativeRoot(handle,'sample'),blocked)
  }
})
