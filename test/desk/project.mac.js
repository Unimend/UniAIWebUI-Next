import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdtempSync, mkdirSync, readdirSync, realpathSync, readFileSync, rmSync, statSync } from 'node:fs'
import { Runtime } from '../../src/desk/runtime.js'
import { LocalSession } from '../../src/providers/local.js'
import { uuid } from '../../src/desk/ledger.js'

test('real sandbox: two approved edits, reject and stop, one manager after restart', async t => {
  const temp = mkdtempSync(join(realpathSync(tmpdir()),'uniai-desk-'))
  const path = join(temp,'临时工程')
  mkdirSync(path)
  const config = { root:join(temp,'runtime'), open:(_client,_root,old) => new LocalSession(old,0) }
  let rt = new Runtime(config)
  t.after(async () => { await rt.close(); rmSync(temp,{recursive:true,force:true}) })
  const send = args => rt.command({key:uuid(), ...args})
  const {thread} = send({op:'open',path,client:'local'})
  const manager = rt.store.thread(thread).manager
  async function draft(text) {
    const command = {op:'send',thread,text,client:'local',key:uuid()}
    const {batch} = send(command)
    assert.equal(send(command).replay,true)
    const result = await rt.wait(batch)
    assert.equal(result.state,'approval',result.error)
    assert.equal(result.proposal.checks[0].via,'Codex · command/exec')
    assert.equal(result.reviews.length,1)
    assert.deepEqual(rt.store.events(thread,0).filter(e=>e.kind==='review-materials' && e.batch===batch)
      .map(e=>e.data),[{revision:result.proposal.revision,count:1,via:'Codex · fs/readFile'}])
    return { thread,batch,revision:result.proposal.revision }
  }
  const file = join(path,'index.html')
  const a = await draft('创建一个名为「松间」的网页')
  assert.deepEqual(readdirSync(path),[])
  const approval = {op:'approve',key:uuid(),...a}
  send(approval)
  const ready = await rt.wait(a.batch)
  assert.equal(ready.state,'done',ready.error)
  const prev = readFileSync(file,'utf8')
  assert.ok(prev.includes('<h1>松间</h1>'))
  const inode = statSync(file).ino
  assert.equal(send(approval).replay,true)
  assert.equal(inode,statSync(file).ino)
  await rt.close()
  rt = new Runtime(config)
  assert.equal(send({op:'open',path,client:'local'}).thread,thread)
  assert.equal(rt.store.thread(thread).manager,manager)
  const b = await draft('把标题改为「山泉」，请独立审查')
  send({op:'approve',...b})
  assert.equal((await rt.wait(b.batch)).state,'done')
  assert.equal(rt.store.thread(thread).memory.length,2)
  const current = readFileSync(file,'utf8')
  assert.equal(current,prev.replaceAll('松间','山泉'))
  const c = await draft('把标题改为「这次拒绝」，请独立审查')
  send({op:'reject',...c})
  assert.throws(() => send({op:'approve',...c}))
  const d = send({op:'send',thread,text:'把标题改为「取消」，请独立审查',client:'local'})
  send({op:'stop',thread,...d})
  assert.equal((await rt.wait(d.batch)).state,'stopped')
  assert.equal(readFileSync(file,'utf8'),current)
})
