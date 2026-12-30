import test from 'node:test'
import assert from 'node:assert/strict'
import {chmodSync,linkSync,mkdirSync,renameSync,symlinkSync,writeFileSync} from 'node:fs'
import {dirname,join} from 'node:path'
import {createNativeRoot,bindNativeRoot,resumeNativeRoot,ownsNativeSession} from '../../src/providers/native-isolation.js'
import {fixture,blocked} from './provider-isolation-fixture.js'

test('Synthetic untrusted or incomplete registration records cannot enable native resume',t=>{
  for (const fault of ['mismatch','permissions','symlink','hardlink','missing']) {
    const scope=fixture(t,{role:'batch/report'})
    const handle=createNativeRoot(scope)
    const record={id:'sample',nativeProof:bindNativeRoot(handle,'sample')}
    const binding=join(dirname(handle.root),'binding')
    if (fault==='mismatch') writeFileSync(binding,'invalid')
    if (fault==='permissions') chmodSync(binding,0o644)
    if (fault==='hardlink') linkSync(binding,binding+'-alias')
    if (fault==='missing' || fault==='symlink') renameSync(binding,binding+'-moved')
    if (fault==='symlink') symlinkSync(binding+'-moved',binding)
    assert.equal(ownsNativeSession(scope,record),false)
    assert.throws(()=>resumeNativeRoot(scope,record),blocked)
  }
})

test('Synthetic symlinked or shared storage roots are rejected before any registration',t=>{
  const scope=fixture(t)
  const path=join(scope.root,'native')
  const other=fixture(t)
  symlinkSync(other.root,path)
  assert.throws(()=>createNativeRoot(scope),blocked)
  mkdirSync(join(other.root,'native'),{mode:0o700})
  chmodSync(join(other.root,'native'),0o755)
  assert.throws(()=>createNativeRoot(other),blocked)
})
