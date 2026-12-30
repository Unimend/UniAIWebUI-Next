import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { Acp } from '../src/clients/acp.js'

function connection(t) {
  const child = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough(),
    kill() { this.stdout.end(); this.stderr.end() }
  })
  const sent = []
  child.stdin.on('data', chunk => sent.push(JSON.parse(chunk)))
  const acp = new Acp(child)
  t.after(() => acp.close())
  const send = message => child.stdout.write(JSON.stringify({ jsonrpc:'2.0', ...message }) + '\n')
  const chunk = (sessionId, text, sessionUpdate = 'agent_message_chunk') =>
    send({ method:'session/update', params:{ sessionId, update: { sessionUpdate, content:{ type:'text', text } } } })
  return { acp, send, sent, chunk }
}

test('ACP keeps only visible text for the requested session and exact per-turn usage', async t => {
  const { acp, send, sent, chunk } = connection(t)
  const turn = acp.prompt('s1', 'review')
  assert.equal(sent[0].method, 'session/prompt')
  chunk('s2', 'unrelated')
  chunk('s1', 'not a visible message', 'agent_thought_chunk')
  chunk('s1', 'a')
  chunk('s1', 'b')
  const usage = { totalTokens: 11, inputTokens: 2, outputTokens: 3, cachedReadTokens: 6 }
  send({ id:1, result:{ stopReason:'end_turn', usage } })
  assert.deepEqual(await turn, { text:'ab', tokens:11, usage })
  const unknown = acp.prompt('s1', 'fix')
  send({ id:2, result:{ stopReason:'end_turn' } })
  assert.equal((await unknown).tokens, null)
})

test('ACP declines unrequested permissions and filesystem RPCs', async t => {
  const { acp, send, sent, chunk } = connection(t)
  const turn = acp.prompt('s1', 'review')
  send({ id:100, method:'session/request_permission', params:{} })
  send({ id:101, method:'fs/read_text_file', params:{} })
  assert.equal(sent[1].result.outcome.outcome, 'cancelled')
  assert.equal(sent[2].error.code, -32601)
  chunk('s1', '', 'tool_call')
  send({ id:1, result:{ stopReason:'end_turn' } })
  await assert.rejects(turn, /工具调用/)
})

test('ACP does not send a prompt if no Gemini model is confirmed', async t => {
  const { acp, send, sent } = connection(t)
  const session = acp.create('/example')
  send({ id:1, result:{ sessionId:'s', configOptions:[] } })
  await assert.rejects(session, /Gemini/)
  assert.deepEqual(sent.map(m => m.method), ['session/new'])
})
