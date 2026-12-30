import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { spawn } from 'node:child_process'
import { request } from 'node:http'
import { createServer } from 'node:net'
import { join, dirname } from 'node:path'
import { linkSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import { ROOT } from '../../src/common.js'
import { socketRequest } from '../../src/desk/transport.js'

async function freePort() {
  const server = createServer()
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  const {port} = server.address()
  await new Promise(resolve => server.close(resolve))
  assert.ok(port > 1024 && ![4280,4397,4398].includes(port))
  return port
}

function launch(file,env,ready) {
  const child = spawn(process.execPath,[join(ROOT,'src',file)],{
    cwd:ROOT,env,stdio:['ignore','pipe','pipe']
  })
  let log = ''
  const started = new Promise((resolve,reject) => {
    const timeout = setTimeout(() => reject(new Error(file + ' 启动超时 ' + log)),7000)
    child.once('error',e => { clearTimeout(timeout); reject(e) })
    child.once('exit',code => {
      clearTimeout(timeout)
      reject(new Error(file + ' 启动失败 ' + code + ' ' + log))
    })
    child.stderr.on('data',chunk => { log += chunk })
    child.stdout.on('data',chunk => {
      log += chunk
      if (log.includes(ready)) { clearTimeout(timeout); resolve() }
    })
  })
  return {
    started,
    async close() {
      if (child.exitCode !== null || child.signalCode !== null || !child.pid) return
      const exited = once(child,'exit')
      child.kill('SIGTERM')
      await exited
    }
  }
}

function gateway(port) {
  let workspace
  const origin = 'http://127.0.0.1:' + port
  function http(payload, override = {}, path = payload ? '/api' : '/') {
    const headers = payload ? {
      origin,'x-uniai-desk':'2','x-uniai-workspace':workspace,'content-type':'application/json',...override
    } : override
    for (const key of Object.keys(headers)) if (headers[key] == null) delete headers[key]
    return new Promise((resolve,reject) => {
      const req = request({
        host:'127.0.0.1',port,path,method:payload ? 'POST':'GET',
        headers,agent:false
      },res => {
        let body = ''
        res.setEncoding('utf8')
        res.on('data',chunk => { body += chunk })
        res.on('error',reject)
        res.on('end',() => resolve({status:res.statusCode, headers:res.headers, body}))
      })
      req.on('error',reject)
      req.setTimeout(5000,() => req.destroy(new Error('HTTP 请求超时')))
      req.end(payload && JSON.stringify(payload))
    })
  }
  const subscribe = () => new Promise((resolve,reject) => {
    const req = request({host:'127.0.0.1',port,path:'/events',method:'POST',agent:false,
      headers:{origin,'x-uniai-desk':'2','x-uniai-workspace':workspace,'content-type':'application/json',accept:'text/event-stream'}},stream => {
      clearTimeout(deadline)
      if (stream.statusCode !== 200) {
        stream.destroy()
        return reject(new Error('无法订阅游标 ' + stream.statusCode))
      }
      const frames = [], cursors = []
      let tail = ''
      stream.setEncoding('utf8')
      stream.on('data',chunk => {
        const next = (tail + chunk).split('\n\n')
        tail = next.pop()
        for (const frame of next) {
          if (frame === ': alive') continue
          frames.push(frame)
          cursors.push(Number(frame.match(/^id: (\d+)\ndata: \1$/)?.[1]))
        }
      })
      stream.on('error',() => {}) // Web is deliberately stopped mid-stream.
      resolve({stream,frames,cursors})
    })
    const deadline = setTimeout(() => req.destroy(new Error('等待游标超时')),5000)
    req.on('error',error => { clearTimeout(deadline); reject(error) })
    req.end('{}')
  })
  async function api(payload) {
    const {status,body} = await http(payload)
    assert.equal(status,200,body)
    return JSON.parse(body).value
  }
  const command = body => api({op:'command',body:{key:randomUUID(),...body}})
  async function open() {
    const page=await http()
    workspace=page.body.match(/name="uniai-workspace" content="([a-f0-9]{32})"/)?.[1]
    assert.ok(workspace)
    return {...page,workspace}
  }
  return { origin,http,api,command,subscribe,open }
}

async function until(action,timeout = 10000) {
  const deadline = Date.now() + timeout
  do {
    const value = await action()
    if (value) return value
    await delay(35)
  } while (Date.now() < deadline)
  assert.fail('未在限定时间内获取预期的任务状态')
}

test('独立 HTTP 工作台校验来源和工程范围，重启 Web 不取消任务，按序补发且命令去重', { timeout:30000 }, async t => {
  const port = await freePort()
  const {origin,http,api,command,subscribe,open} = gateway(port)
  // macOS sockaddr_un paths are short. Use an independent socket, blank
  // home and exercise directory, never the user's running desk or clients.
  const base = mkdtempSync(join(realpathSync('/tmp'),'uniai-http-'))
  const env = {
    HOME:join(base,'home'),TMPDIR:base,LANG:'en_US.UTF-8',PATH:'/usr/bin:/bin',
    UNIAI_PORT:String(port),UNIAI_DESK_ROOT:join(base,'runtime'),UNIAI_PRACTICE_ROOT:join(base,'practice')
  }
  const socket = join(env.UNIAI_DESK_ROOT,'service.sock')
  let runtime, web
  t.after(async () => {
    await web?.close()
    await runtime?.close()
    rmSync(base,{recursive:true,force:true})
  })
  mkdirSync(env.HOME)
  runtime = launch('daemon.js',env,socket)
  await runtime.started
  const inode = statSync(socket).ino
  assert.equal(statSync(socket).mode & 0o777,0o600)
  web = launch('web.js',env,origin)
  await web.started
  const page = await open()
  assert.equal(page.status,200)
  assert.match(page.headers['content-security-policy'],/frame-ancestors 'none'/)
  assert.equal(page.headers['cache-control'],'no-store')
  for (const path of ['/live.js','/desk/live.js']) {
    const script = await http(null,{},path)
    assert.equal(script.status,200)
    assert.match(script.body,/export function startLive/)
  }

  const emptyWorkspace=await api({op:'state'})
  assert.equal(emptyWorkspace.hasReplay,false)
  assert.equal(emptyWorkspace.hasNight,false)
  assert.equal(emptyWorkspace.archive.available,true)
  assert.equal((await api({op:'archive-location'})).path,join(base,'UniAI 档案'))
  for (const path of ['/proof','/night','/runs']) assert.equal((await http(null,{},path)).status,404)
  for (const payload of [{op:'pick'},{op:'proof',body:{op:'state'}},{op:'archive-open',path:base}])
    assert.equal((await http(payload)).status,400)
  const practice = {key:randomUUID(),op:'practice',client:'local'}
  for (const headers of [
    {origin:null},{origin:'https://example.invalid'},{host:'example.invalid',origin:'http://example.invalid'},
    {'x-uniai-desk':null},{'content-type':'text/plain'}
  ]) {
    const response = await http({op:'command',body:practice},headers)
    assert.equal(response.status,400)
    assert.ok(JSON.parse(response.body).error)
    const feed = await http({},{accept:'text/event-stream',...headers},'/events')
    assert.equal(feed.status,400)
  }
  assert.equal((await http({op:'command',body:practice},{accept:'text/event-stream'},'/events')).status,400)
  assert.equal((await http({}, {},'/events')).status,400)
  assert.deepEqual((await api({op:'state'})).threads,[])
  const {thread} = await command(practice)
  const project = (await api({op:'state',thread})).threads[0].path
  assert.equal(dirname(project),env.UNIAI_PRACTICE_ROOT)
  const other = join(base,'other')
  mkdirSync(other)
  const outside = join(other,'notes.txt')
  const hidden = '仅供边界测试的内容'
  writeFileSync(outside,hidden)
  writeFileSync(join(project,'.env'),hidden)
  writeFileSync(join(project,'index.html'),'<h1>临时页面</h1>')
  symlinkSync(other,join(project,'alias'))
  linkSync(outside,join(project,'linked.txt'))
  const otherThread = (await command({op:'open',client:'local',path:other})).thread
  assert.deepEqual((await api({op:'list',thread})).map(f => f.name),['index.html'])
  assert.equal((await api({op:'file',thread,path:'index.html'})).text,'<h1>临时页面</h1>')
  for (const path of [outside,'../../other/notes.txt','.env','linked.txt','alias/notes.txt']) {
    const result = await http({op:'file',thread,path})
    assert.equal(result.status,400,path)
    assert.ok(!result.body.includes(hidden))
  }
  assert.equal((await http({op:'list',thread,dir:'alias'})).status,400)

  let after = (await api({op:'state',thread})).cursor
  const first = await subscribe(), second = await subscribe()
  const initialCursor = after
  for (const page of [first,second]) {
    assert.match(page.stream.headers['content-type'],/^text\/event-stream/)
    await until(() => page.cursors[0] === initialCursor)
  }
  const events = []
  const poll = async () => {
    const state = await api({op:'state',thread,after})
    if (state.unchanged) return
    for (const e of state.events) {
      assert.equal(e.thread,thread)
      assert.ok(e.seq > (events.at(-1)?.seq ?? after))
      events.push(e)
    }
    after = state.cursor
    return state.batches.at(-1)
  }
  const send = { key:randomUUID(),op:'send',thread,client:'local',text:'并行检查工程' }
  const responses = await Promise.all([command(send),command(send)])
  const accepted = responses.find(r => !r.replay)
  assert.deepEqual(responses.find(r => r.replay),{...accepted,replay:true})
  const {batch} = accepted
  const active = await until(async () => {
    const b = await poll()
    return b?.state === 'working' && b.roles.some(r => r.status === 'running') && b
  })
  assert.equal(active.id,batch)
  assert.ok(events.some(e => e.kind === 'delta'))
  await until(() => first.cursors.at(-1) > initialCursor && second.cursors.at(-1) > initialCursor)
  first.stream.destroy()
  await web.close()
  await until(() => second.stream.destroyed)
  // Observe progress over this test's private socket while HTTP is offline.
  const offline = await until(async () => {
    const state = await socketRequest({op:'state',thread,after},socket)
    return state.events?.some(e => e.batch === batch) && state
  })
  assert.equal(offline.batches.at(-1).id,batch)
  web = launch('web.js',env,origin)
  await web.started
  assert.equal(statSync(socket).ino,inode)
  assert.equal((await open()).workspace,page.workspace)
  const resumed = await subscribe()
  await until(() => resumed.cursors[0] >= offline.cursor)
  assert.deepEqual(await command(send),{...accepted,replay:true})
  const different = await http({op:'command',body:{...send,text:'同编号的另一项任务'}})
  assert.equal(different.status,400)
  const result = await until(async () => {
    const b = await poll()
    return b?.terminal && b
  })
  assert.equal(result.id,batch)
  assert.equal(result.state,'done',result.error)
  assert.equal(result.metrics.calls,5)
  assert.equal(result.metrics.tokens,null)
  await until(() => resumed.cursors.at(-1) >= after)
  for (const page of [first,second,resumed]) {
    assert.ok(page.frames.length > 0)
    assert.ok(page.cursors.every((n,i) => Number.isSafeInteger(n) && n > (page.cursors[i-1] ?? -1)))
  }
  resumed.stream.destroy()
  t.diagnostic('两页 SSE 仅发送递增编号，关闭和重启 Web 后按原游标补发')
  assert.ok(offline.events.every(e => events.some(seen => seen.seq === e.seq)))
  const evidence = await api({op:'evidence',thread,batch})
  assert.deepEqual(events.filter(e => e.batch === batch && e.kind !== 'delta').map(e => e.seq),evidence.map(e => e.seq))
  assert.equal((await api({op:'state',thread,after})).unchanged,true)
  const entries = await api({op:'entries',thread,batch})
  assert.equal(entries.filter(e => e.kind === 'user').length,1)
  assert.equal((await http({op:'entries',thread:otherThread,batch})).status,400)
  assert.equal((await http({op:'record',thread:otherThread,id:entries[0].id})).status,400)
  assert.deepEqual(await api({op:'search',thread:otherThread,query:'并行检查工程'}),[])
  assert.deepEqual(readdirSync(other),['notes.txt'])

  // The browser gateway and Unix socket both load the envelope. Neither
  // hop may truncate a valid user message in UTF-8 or silently drop its end.
  const initial=await api({op:'state'})
  assert.equal(initial.inputLimit,1048576)
  const text='风'.repeat(initial.inputLimit-3)+'🌙末尾'
  const invalid=await http({op:'command',body:{key:randomUUID(),op:'send',client:'local',text:text+'尾'}})
  assert.equal(invalid.status,400)
  assert.match(JSON.parse(invalid.body).error,/1048577/)
  assert.equal((await api({op:'state'})).threads.length,initial.threads.length)
  const long=await command({op:'send',client:'local',text})
  const record=await until(async()=>{
    const row=(await api({op:'state',thread:long.thread})).batches.at(-1)
    return row.terminal && row
  })
  assert.equal(record.state,'done',record.error)
  assert.equal(record.characters,initial.inputLimit)
  assert.ok(record.input.length<3000)
  const full=await api({op:'record',thread:long.thread,id:record.inputId})
  assert.equal(full.input.length,text.length)
  assert.ok(full.input===text)
  assert.equal((await api({op:'search',thread:long.thread,query:'🌙末尾'})).at(-1).id,full.id)
  t.diagnostic('1,048,576 Unicode 字符 · HTTP → 本机套接字 → SQLite → 原文回读一致')
})

test('同端口切换两个独立目录，旧页的草稿命令、状态和订阅均不进入另一边', {timeout:30000}, async t=>{
  const port=await freePort()
  async function environment() {
    const base=mkdtempSync(join(realpathSync('/tmp'),'uniai-origin-'))
    const env={HOME:join(base,'home'),TMPDIR:base,LANG:'en_US.UTF-8',PATH:'/usr/bin:/bin',
      UNIAI_PORT:String(port),UNIAI_DESK_ROOT:join(base,'runtime'),UNIAI_PRACTICE_ROOT:join(base,'practice')}
    mkdirSync(env.HOME)
    const desk=gateway(port)
    const rt=launch('daemon.js',env,join(env.UNIAI_DESK_ROOT,'service.sock'))
    let web
    t.after(async()=>{
      await web?.close()
      await rt.close()
      rmSync(base,{recursive:true,force:true})
    })
    await rt.started
    return {desk,close:()=>web.close(),async start(){
      web=launch('web.js',env,desk.origin)
      await web.started
      return (await desk.open()).workspace
    }}
  }
  const left=await environment(),right=await environment()
  const a=await left.start()
  const {thread}=await left.desk.command({op:'practice',client:'local'})
  await left.close()
  const b=await right.start()
  assert.notEqual(a,b)
  const attempt={op:'command',body:{op:'send',key:randomUUID(),text:'合成草稿不应交给另一个工作台',client:'local'}}
  for (const payload of [{op:'state'},attempt]) {
    const stale=await left.desk.http(payload)
    assert.equal(stale.status,409)
    assert.match(stale.body,/工作台不匹配/)
    assert.equal((await right.desk.http(payload,{'x-uniai-workspace':null})).status,409)
  }
  await assert.rejects(left.desk.subscribe(),/409/)
  assert.equal((await right.desk.api({op:'lookup',key:attempt.body.key})).accepted,false)
  assert.deepEqual((await right.desk.api({op:'state'})).threads,[])
  await right.close()
  assert.equal(await left.start(),a)
  assert.deepEqual((await left.desk.api({op:'state'})).threads.map(row=>row.id),[thread])
  assert.equal((await right.desk.http({op:'state'})).status,409)
})

