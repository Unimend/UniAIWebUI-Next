import test from 'node:test'
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {writeFileSync} from 'node:fs'
import {dirname,join} from 'node:path'
import {createNativeRoot,bindNativeRoot,nativeInvocation,sandboxProfile} from '../../src/providers/native-isolation.js'
import {fixture} from './provider-isolation-fixture.js'

// The only process in this test is the system file reader inside the
// kernel sandbox. Its inputs are limited to these newly created markers.
test('macOS synthetic reader sees its own role only, including no read access to binding proofs',
  {skip:process.platform!=='darwin'},t=>{
    const scope=fixture(t)
    const manager=createNativeRoot(scope)
    bindNativeRoot(manager,'synthetic')
    const {cwd,env}=nativeInvocation(manager)
    const profile=sandboxProfile(manager,{fixtureReader:true})
    const read=path=>spawnSync('/usr/bin/sandbox-exec',['-p',profile,'/bin/cat',path],{
      cwd,env,encoding:'utf8',timeout:5000
    })
    const marker=dir=>{
      const path=join(dir,'sample')
      writeFileSync(path,'synthetic',{flag:'wx'})
      return path
    }
    for (const dir of [manager.home,manager.tmp,manager.cwd,manager.config,manager.sqlite,manager.xdg]) {
      const result=read(marker(dir))
      assert.equal(result.status,0,result.stderr || result.error?.code || result.signal)
      assert.equal(result.stdout,'synthetic')
    }
    const unrelated=[{role:'batch/A'},{client:'grok'},{project:'other'}]
      .map(change=>marker(createNativeRoot({...scope,...change}).home))
    for (const file of [...unrelated,marker(scope.root),join(dirname(manager.root),'binding')]) {
      const result=read(file)
      assert.equal(result.status,1,result.stderr)
      assert.equal(result.stdout,'')
    }
  })
