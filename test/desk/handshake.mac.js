import test from 'node:test'
import assert from 'node:assert/strict'
import {EventEmitter} from 'node:events'
import {PassThrough} from 'node:stream'
import {AcpSession} from '../../src/providers/acp.js'
import {CodexSession} from '../../src/providers/codex.js'
import {bindNativeRoot,createNativeRoot,resumeNativeRoot} from '../../src/providers/native-isolation.js'
import {fixture,blocked} from './provider-isolation-fixture.js'

// An in-memory protocol peer, never a process. Even a purportedly empty
// account must not trigger discovery, login or a local application launch.
for (const client of ['codex','gemini','grok']) {
  test('Synthetic '+client+' protocol opens and resumes only a locally registered conversation',async t=>{
    const scope=fixture(t,{client})
    const sent=[]
    const nativeId='synthetic-session'
    const codex=client==='codex'
    const thread={thread:{id:nativeId},model:'synthetic'}
    // Grok requires a numbered, first-party model, even for an in-memory peer.
    const modelId=client==='grok'?'grok-4.7':client+'-test'
    const acp={sessionId:nativeId,models:{currentModelId:modelId,
      availableModels:[{modelId,name:client+' test'}]}}
    const responses={
      initialize:codex?{}:{protocolVersion:1,agentCapabilities:{sessionCapabilities:{resume:{}}}},
      'account/read':{account:{type:'chatgpt'}},
      'thread/start':thread,'thread/resume':thread,'session/new':acp,'session/resume':acp
    }
    const open=async previous=>{
      const root=previous?resumeNativeRoot(scope,previous):createNativeRoot(scope)
      const child=Object.assign(new EventEmitter(),{
        stdin:new PassThrough(),stdout:new PassThrough(),stderr:new PassThrough(),
        kill() { this.stdout.end(); this.stderr.end() }
      })
      const peer=codex?new CodexSession(child):new AcpSession(child)
      child.stdin.on('data',line=>{
        const {method,id,params}=JSON.parse(line)
        sent.push(method)
        if (method==='initialized') return
        assert.ok(Object.hasOwn(responses,method))
        if (params.cwd) assert.equal(params.cwd,root.cwd)
        if (method.endsWith('/resume')) assert.equal(params.threadId??params.sessionId,nativeId)
        queueMicrotask(()=>child.stdout.write(JSON.stringify({id,result:responses[method]})+'\n'))
      })
      try {
        await peer.open(client,root.cwd,previous)
        if(!codex)assert.equal(peer.modelId,modelId)
        return {id:peer.id,nativeProof:bindNativeRoot(root,peer.id)}
      } finally {peer.close()}
    }
    await assert.rejects(open({id:nativeId}),blocked)
    assert.deepEqual(sent,[])
    const record=await open()
    assert.deepEqual(await open(record),record)
    assert.deepEqual(sent,codex?
      ['initialize','initialized','account/read','thread/start','initialize','initialized','account/read','thread/resume']:
      ['initialize','session/new','initialize','session/resume'])
  })
}
