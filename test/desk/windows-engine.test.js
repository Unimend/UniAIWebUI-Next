import {test} from 'node:test'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {registryEntries} from '../../src/windows/registry.js'
import {privateText,eligible} from '../../src/executor/project-snapshot.js'
import {diagnostic} from '../../src/executor/project-sandbox.js'
import {validateSteps} from '../../src/executor/page-check.js'
import {toolPlan} from '../../src/desk/project-jobs.js'

test('only exact, integrity-locked registry packages enter the Windows download broker',()=>{
  const integrity='sha512-'+createHash('sha512').update('test').digest('base64')
  const resolved='https://registry.npmjs.org/@uniai/sample/-/sample-1.0.0.tgz'
  const valid={integrity,resolved}
  assert.deepEqual(registryEntries({'':{},a:valid,b:valid}),[[integrity,resolved]])
  assert.deepEqual(registryEntries({p:{...valid,optional:true,os:['darwin']}}),[])
  for(const entry of [{resolved},{integrity}, {...valid,integrity:'sha512-X'},...[
    'https://example.invalid/x/-/x.tgz','http://registry.npmjs.org/pkg/-/a.tgz',
    'https://registry.npmjs.org/../-/a.tgz',resolved+'?q=1',resolved+'#redirect',resolved+'/../next'
  ].map(url=>({integrity,resolved:url}))])assert.throws(()=>registryEntries({p:entry}))
})
test('sensitive inputs stay out of snapshots and tool output',()=>{
  for(const key of ['_auth'+'Token','-auth'+'-token','_auth'+'_token']){
    assert.ok(privateText(Buffer.from('//registry.npmjs.org/:'+key+'=sample')))
    assert.doesNotMatch(diagnostic(key+'=sample'),/sample/)
  }
  const header='-----BE'+'GIN RSA PRIVATE KEY-----'
  assert.ok(privateText(Buffer.from(header)))
  assert.doesNotMatch(diagnostic(header+'\nprivate fragment\n-----END RSA PRIVATE KEY-----'),/private fragment/)
  for(const file of ['.env','.git/config','node_modules/some/file','data.sqlite','personal.pem'])assert.equal(eligible(file),false)
})
test('manager access is scoped to the project and named tools',()=>{
  const run={thread:{projectTools:false},b:{}}
  assert.throws(()=>toolPlan(run,['test']),/未授权/)
  run.thread.projectTools=true
  assert.deepEqual(toolPlan(run,['test','build','browser'],[{click:'下一页',expect:'完成'}]),['test','build','browser'])
  for(const list of [['exec'],['build','build'],['npm run test'],['git-push'],['test',{args:['extra']}]]){
    assert.throws(()=>toolPlan(run,list))
  }
  assert.throws(()=>validateSteps([{click:'按钮',expect:'完成',script:'none'}]))
})
