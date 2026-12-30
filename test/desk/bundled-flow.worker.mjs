// Run only via bundled-flow.mac.js. The provider session is synthetic.
// Runtime, Workspace, CodexExecutor, official binary and files are real.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import cp from 'node:child_process'
import fs from 'node:fs'
import sqlite from 'node:sqlite'
import { syncBuiltinESMExports } from 'node:module'
import { homedir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const base = process.cwd()
const root = join(base,'runtime'), path = join(base,'project')
const vendor = fileURLToPath(new URL('../../../UniAI-Runtime/codex',import.meta.url))
const source = fileURLToPath(new URL('../../src',import.meta.url))
const bundled = join(vendor,'darwin-arm64','CodexCLI.app','Contents','MacOS','codex')
const version = '0.180.0-alpha.5.1'
assert.match(base,/^\/private\/tmp\/uniai-bundled-[a-zA-Z0-9]+$/)
assert.equal(homedir(),join(base,'home'))
assert.equal(process.env.CFFIXED_USER_HOME,homedir())
assert.equal(process.env.TMPDIR,join(base,'tmp'))
assert.equal(process.env.PATH,'/usr/bin:/bin')
assert.deepEqual(Object.keys(process.env).filter(key => /CODEX|OPENAI|GEMINI|GROK|TOKEN|API_KEY|NODE_OPTIONS/i.test(key)),[])

// Audit the Runtime's JS file paths before the application is imported.
// This is a regression assertion, not an OS sandbox. No fsync, file bytes,
// policy decision, command output or native sandbox result is substituted.
const denied = [], executions = {}, homes = new Set()
function record(kind) { executions[kind] = (executions[kind] ?? 0) + 1 }
function reject(message) {
  denied.push(message)
  throw new Error(message)
}
const paths = {read:new Set(),write:new Set()}
const clientRoot = join(root,'native','test','gemini')
const programs = new Set([process.execPath,'/usr/bin/diff','/usr/bin/xmllint','/bin/cat'])
const inside = (file,parent) => file===parent || file.startsWith(parent+sep)
const lstat = fs.lstatSync
const fsync = fs.fsyncSync
const descriptors = new Map()
function audit(target,write=false) {
  if (Number.isInteger(target)) target = descriptors.get(target)
  if (target instanceof URL) target = fileURLToPath(target)
  if (Buffer.isBuffer(target)) target = target.toString()
  if (typeof target !== 'string') return reject('未知文件参数')
  const file = resolve(target)
  const dir = [base,source,vendor].find(d => inside(file,d))
  if (write ? dir!==base : !dir && !programs.has(file)) return reject('测试尝试越界访问文件')
  if (dir===base && !inside(file,clientRoot) &&
    /(?:^|\/)(?:\.?(?:codex|gemini|grok|agy)|(?:Codex|ChatGPT)\.app)(?:\/|$)/i.test(file))
    return reject('不允许探测客户端或用户历史')
  if (dir) {
    let entry = dir
    for (const component of file.slice(dir.length).split(sep)) {
      entry = join(entry,component)
      const stat = lstat(entry,{throwIfNoEntry:false})
      if (!stat) break
      if (stat.isSymbolicLink()) return reject('拒绝通过链接访问文件')
    }
  }
  paths[write?'write':'read'].add(file)
  return file
}
const writes = flags => typeof flags==='number' ?
  !!(flags & (fs.constants.O_RDWR | fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | fs.constants.O_APPEND)) :
  typeof flags==='string' && /[aw+]/.test(flags)
function watch(api,name,mode) {
  const original = api[name]
  if (typeof original!=='function') return
  const guarded = function (target,...rest) {
    const writing = mode==='open' ? writes(rest[0]) : mode==='access' ? !!(rest[0] & fs.constants.W_OK) :
      mode==='read' ? writes(rest[0]?.flag ?? rest[0]?.flags) : true
    const file = audit(target,writing)
    if (mode==='both') audit(rest[0],true)
    const result = original.call(this,target,...rest)
    if (name==='openSync') descriptors.set(result,file)
    return result
  }
  if (original.native) guarded.native = function (target,...rest) {
    audit(target)
    return original.native.call(this,target,...rest)
  }
  api[name] = guarded
}
for (const [mode,names] of Object.entries({
  open:['open'], access:['access'], both:['copyFile','cp','link','rename','symlink'],
  read:['exists','stat','statfs','lstat','realpath','readFile','readlink','readdir','opendir',
    'watch','watchFile','unwatchFile','createReadStream','openAsBlob'],
  write:['appendFile','chmod','chown','lchmod','lchown','lutimes','mkdir','mkdtemp','mkdtempDisposable',
    'rm','rmdir','truncate','unlink','utimes','writeFile','createWriteStream']
})) for (const name of names) {
  watch(fs,name,mode)
  watch(fs,name+'Sync',mode)
  watch(fs.promises,name,mode)
}
const closeFD = fs.closeSync
fs.closeSync = function (fd) {
  descriptors.delete(fd)
  return closeFD.call(this,fd)
}
const dbFile = join(root,'desk.sqlite')
// node:sqlite's named exports are not rebound by syncBuiltinESMExports.
// Check the actual opened database before its first statement instead.
const sql = sqlite.DatabaseSync.prototype
for (const name of ['exec','prepare']) {
  const invoke = sql[name]
  sql[name] = function (...args) {
    if (audit(this.location(),true)!==dbFile) return reject('仅允许使用临时 Runtime 的数据库')
    return invoke.apply(this,args)
  }
}
for (const [key,dir] of Object.entries(process.env)) {
  if (['HOME','TMPDIR'].includes(key) || key.startsWith('XDG_')) {
    assert.ok(dir.startsWith(base+sep))
    assert.deepEqual(fs.readdirSync(dir),[])
  }
}

// Unknown invocations fail before launch. Nothing supplies synthetic
// process output, policy decisions, command exit codes or RPC results.
function toolKind([tool,...argv]) {
  const exact = expected => expected.length===argv.length && expected.every((arg,i)=>arg===argv[i])
  if (tool === bundled && argv.length === 2) {
    if (argv[0] === 'app-server' && argv[1] === '--stdio') return 'reader'
    if (argv[0] === '--codex-run-as-apply-patch') {
      const operation = argv[1].match(/^\*\*\* Begin Patch\n\*\*\* (Add File|Update File): (?:app\.js|index\.html)\n/)
      if (operation) return operation[1]
    }
  }
  if (tool === '/bin/cat' && (exact(['--','./app.js']) || exact(['--','./index.html']))) return 'read'
  if (tool === '/usr/bin/xmllint' && exact(['--html','--nonet','--xpath','boolean(//body | //head)','./index.html'])) return 'html'
  if (tool === process.execPath) {
    if (exact(['--check','--','./app.js'])) return 'syntax'
    if (exact(['--permission','--allow-fs-read=.','--disable-proto=throw','--disallow-code-generation-from-strings',
      '--experimental-vm-modules','--test','--test-isolation=none','--test-reporter=tap','--','./build-runner.mjs'])) return 'node:test'
  }
  return reject('未授权的沙箱工具')
}
function classify(file,args,options) {
  if (file === '/usr/bin/diff' && !options.shell && args.length===7 &&
    args[0]==='-u' && args[1]==='-L' && args[3]==='-L' &&
    args.slice(5).every(path=>path==='/dev/null' || path.startsWith(join(root,'artifacts')+sep))) return 'diff'
  if (file !== bundled || !options.cwd?.startsWith(root + sep) || options.shell ||
    !options.env?.HOME?.startsWith(root + sep) || options.env.CODEX_HOME !== join(options.env.HOME,'config') ||
    options.env.PATH!=='/usr/bin:/bin' || options.env.TMPDIR!==join(options.env.HOME,'tmp') ||
    options.env.CFFIXED_USER_HOME!==options.env.HOME || options.env.CODEX_SQLITE_HOME!==join(options.env.HOME,'sqlite') ||
    options.env.SQLITE_HOME!==options.env.CODEX_SQLITE_HOME ||
    Object.entries(options.env).some(([k,v])=>!['HOME','CFFIXED_USER_HOME','CODEX_HOME','CODEX_SQLITE_HOME','SQLITE_HOME','TMPDIR','PATH','LANG'].includes(k) &&
      (!/^XDG_(CONFIG|CACHE|DATA|STATE)_HOME$/.test(k) || !v.startsWith(options.env.HOME+sep)))) {
    return reject('只允许在隔离的空白环境中运行 Next 封装的二进制')
  }
  homes.add(options.env.HOME)
  if (args.length === 1 && args[0] === '--version') return 'version'
  if (args[0] === 'execpolicy' && args[1] === 'check' && args[2] === '-r' &&
    args[3] === join(options.env.HOME,'exec.rules') && args[4] === '--') return 'policy/' + toolKind(args.slice(5))
  if (args[0] === 'sandbox' && args[1] === '-P' && ['job','review'].includes(args[2]) && args[3] === '--')
    return toolKind(args.slice(4))
  if (args.length === 2 && args[0] === 'app-server' && args[1] === '--stdio') return 'server'
  return reject('拒绝未列入工程测试的 CLI 操作')
}
for (const name of ['spawn','spawnSync','exec','execSync','execFile','execFileSync','fork']) {
  const run = cp[name]
  cp[name] = function (file,args,options,...rest) {
    if (!['spawn','spawnSync'].includes(name)) return reject('禁止调用其他进程入口')
    const kind = classify(file,args,options ?? {})
    const result = run.call(this,file,args,options,...rest)
    // A successful diff of unequal versions returns 1, with a unified hunk.
    const changed = kind==='diff' && result.status===1 && /^@@ /m.test(result.stdout)
    if (!result.error && result.pid > 0 && (name === 'spawn' || result.status === 0 || changed)) {
      if (kind.startsWith('policy/')) assert.equal(JSON.parse(result.stdout).decision,'allow')
      if (kind === 'version') assert.equal(result.stdout.trim().split(/\s+/).at(-1),version)
      record(kind)
    }
    return result
  }
}
syncBuiltinESMExports()

const { managedCodex } = await import('../../src/managed-codex.js')
assert.equal(managedCodex(),bundled)
assert.equal(fs.realpathSync(bundled),bundled)
assert.ok(fs.lstatSync(bundled).isFile())
const { Peer } = await import('../../src/providers/peer.js')
const sendMessage = Peer.prototype.send
Peer.prototype.send = function (message) {
  if (message.method && !['initialize','initialized','command/exec','fs/getMetadata','fs/readDirectory','fs/readFile'].includes(message.method))
    return reject('不允许访问登录、模型回合或客户端历史')
  return sendMessage.call(this,message)
}
const rpc = Peer.prototype.rpc
Peer.prototype.rpc = async function (method,params,...rest) {
  let kind
  if (method === 'command/exec') {
    kind = toolKind(params.command)
    assert.ok(['read','html','syntax','node:test'].includes(kind))
    assert.ok(params.cwd.startsWith(root + sep) && params.permissionProfile === 'check')
  }
  if (method.startsWith('fs/')) {
    assert.ok(params.path.startsWith(root + sep) && /\/review-\d+(?:\/|$)/.test(params.path))
  }
  const result = await rpc.call(this,method,params,...rest)
  if (kind) {
    if (result.exitCode !== 0) {
      assert.equal(kind,'syntax')
      assert.match(result.stderr,/SyntaxError/)
      record('syntax-error')
    } else {
      if (kind === 'node:test') assert.match(result.stdout,/UNIAI_BUILD_V1 /)
      record(method + '/' + kind)
    }
  } else if (method === 'fs/readFile') {
    assert.ok(Buffer.from(result.dataBase64,'base64').length)
    record(method)
  }
  return result
}
const { CodexExecutor } = await import('../../src/executor/codex.js')
const { Workspace,versionId } = await import('../../src/executor/workspace.js')
const { Runtime } = await import('../../src/desk/runtime.js')
const { memoryHistory } = await import('../../src/desk/project-memory.js')
const { handleOutputs } = await import('../../src/desk/outputs.js')
fs.mkdirSync(path,{mode:0o700})
const client = 'gemini'
const calls = []
const profiles = new Map()
const requests = {first:'创建山岚首页',second:'改为海风',reject:'试改为潮声',fail:'检查脚本错误'}
const initial = '<html><head><title>样例</title></head><body><h1>山岚</h1><script src="./app.js"></script></body></html>\n'
const updated = initial.replace('山岚','海风')
const broken = 'const count = ;\n'
const repaired = 'const count = 7;\n'
const facts = ['首页名称已核验为山岚','首页名称已核验为海风']

function reply(step,data) {
  const first = data.request === requests.first
  if (step === 'manager') return {action:'plan',summary:'开发后交由独立审查',
    tasks:[{id:'dev',role:'开发',kind:'write',brief:'按要求修改页面',paths:['index.html','app.js']}],
    review:{role:'独立审查',brief:'核对指定版本与检查结果'}}
  if (step === 'write') {
    const files = Object.fromEntries(data.files.map(f => [f.path,f.text]))
    if (first && data.attempt === 1) {
      assert.deepEqual(files,{'index.html':null,'app.js':null})
      return {summary:'已生成副本',files:[{path:'index.html',text:initial},{path:'app.js',text:broken}]}
    }
    if (first) {
      assert.equal(data.attempt,2)
      assert.equal(files['index.html'],initial)
      assert.equal(files['app.js'],broken)
      assert.match(data.fix,/app\.js/)
      return {summary:'只更正脚本',files:[{path:'app.js',edits:[{from:'count = ;',to:'count = 7;'}]}]}
    }
    if (data.request === requests.fail) {
      // Repeating an invalid proposal cannot satisfy the repair requirement.
      return {summary:'未能修复',files:[{path:'app.js',text:broken}]}
    }
    const second = data.request === requests.second
    assert.equal(files['index.html'],second ? initial : updated)
    assert.equal(files['app.js'],repaired)
    return {summary:'只修改标题',files:[{path:'index.html',edits:[
      second ? {from:'山岚',to:'海风'} : {from:'海风',to:'潮声'}
    ]}]}
  }
  // A positive model verdict cannot override a failed syntax check.
  if (step === 'review') return {verdict:'pass',summary:'模拟审查员已查阅指定版本'}
  assert.equal(step,'close')
  assert.ok(first || data.request === requests.second)
  assert.equal(data.delivery.status,'written_and_verified')
  assert.equal(data.delivery.receipt,data.verified.revision.slice(0,16))
  assert.equal(fs.readFileSync(join(path,'index.html'),'utf8'),first ? initial : updated)
  assert.equal(fs.readFileSync(join(path,'app.js'),'utf8'),repaired)
  return {answer:'已按核验清单完成交付',receipt:data.delivery.receipt,memory:{
    action:first ? 'add':'replace',kind:'fact',topic:'首页名称',text:facts[first ? 0 : 1],
    ...(!first ? {target:1} : {})
  }}
}

const config = {
  root,practice:join(base,'practice'),catalog:() => [{id:client,available:true,name:'Gemini 模拟会话'}],
  open(id,sessionRoot,previous,_thread,_signal,profile) {
    assert.equal(id,client)
    assert.equal(profile.zone,'test')
    assert.equal(profile.client,client)
    assert.equal(profile.root,sessionRoot)
    assert.ok(sessionRoot.startsWith(join(root,'native','test',client)+sep))
    const session = previous?.id ?? randomUUID()
    if (previous) assert.equal(profiles.get(session),sessionRoot)
    else {
      assert.ok(![...profiles.values()].includes(sessionRoot))
      assert.deepEqual(fs.readdirSync(profile.home),[])
      profiles.set(session,sessionRoot)
    }
    return {id:session,model:'Gemini 模拟会话',canSteer:() => false,close() {},
      async ask(_input,{step,data,onText,signal}) {
        signal.throwIfAborted()
        calls.push({step,session,data:structuredClone(data)})
        const text = JSON.stringify(reply(step,data))
        onText(text)
        return {text,tokens:null}
      }}
  }
}

let rt = new Runtime(config)
const command = (op,fields,key = randomUUID()) => rt.command({key,op,...fields})
const send = (thread,text) => rt.wait(command('send',{thread,client,text}).batch)
const approval = b => ({thread:b.thread,batch:b.id,revision:b.proposal.revision})
async function accept(b) {
  const key = randomUUID(), args = approval(b)
  const receipt = command('approve',args,key)
  const done = await rt.wait(b.id)
  assert.equal(done.state,'done',done.error)
  assert.equal(done.memory,'updated')
  assert.equal(done.verified.revision,b.proposal.revision)
  assert.equal(done.verified.count,b.proposal.files.length)
  assert.equal(done.session,done.reportSession)
  assert.deepEqual(command('approve',args,key),{...receipt,replay:true})
  const publication = rt.store.publication(b.id)
  assert.equal(publication.state,'verified')
  assert.ok(publication.files.every(f => f.verified))
  assert.deepEqual(rt.store.rows('SELECT * FROM resource_locks'),[])
  const events = rt.store.events(b.thread,0,1000).filter(e => e.batch === b.id)
  for (const kind of ['authorized','verified','done']) assert.equal(events.filter(e => e.kind === kind).length,1)
  assert.deepEqual(events.filter(e => e.kind === 'review-materials').map(e => e.data.revision),b.reviews.map(r => r.revision))
  return done
}

function assertReview(b) {
  assert.equal(b.state,'approval',b.error)
  assert.deepEqual(b.allowed,[client])
  assert.ok([b.reviewer,...b.tasks].every(t => t.client === client && t.status === 'done'))
  assert.equal(new Set([b.session,b.reviewer.session,...b.tasks.map(t => t.session)]).size,3)
  assert.equal(b.reviewer.input,b.proposal.revision)
  assert.equal(b.reviewer.verdict,'pass')
  assert.equal(b.proposal.revision,versionId(b.proposal))
  assert.equal(b.verified,undefined)
  assert.equal(rt.store.publication(b.id),undefined)
  const archive = Workspace.openRevision(root,b)
  for (const f of b.proposal.files) {
    const check = b.proposal.checks.find(c => c.name === f.name)
    assert.equal(check.ok,true)
    assert.ok(check.items.find(i => i.kind === 'manifest')?.ok)
    assert.ok(check.items.find(i => i.kind === 'syntax')?.ok)
    const candidate = archive.candidate(f)
    const dir = archive.outputDir(f.actor,f.attempt)
    assert.equal(fs.readFileSync(join(dir,f.name),'utf8'),candidate)
    assert.notEqual(fs.statSync(join(dir,f.name)).ino,fs.statSync(join(archive.revision(b.proposal.number),f.name)).ino)
  }
  const records = rt.store.entries(b.id).filter(row => row.kind === 'turn')
  assert.ok(records.length >= 3 && records.every(row => row.meta.client === client && row.meta.tokens === null))
}

try {
  const probe = new Workspace(root,{}, {id:'default-check'})
  assert.equal(probe.Engine,CodexExecutor,'Workspace 必须默认使用封装的官方 CLI')
  assert.equal(rt.Engine ?? probe.Engine,CodexExecutor)
  const {thread} = command('open',{path,client})
  const manager = rt.store.thread(thread).manager
  const first = await send(thread,requests.first)
  assertReview(first)
  assert.deepEqual(fs.readdirSync(path),[])
  assert.deepEqual(first.reviews.map(r => r.verdict),['return','pass'])
  const reviews = calls.filter(c => c.step === 'review')
  const writes = calls.filter(c => c.step === 'write')
  assert.equal(writes.length,2)
  assert.equal(writes[0].session,writes[1].session)
  assert.equal(reviews[0].session,reviews[1].session)
  assert.deepEqual(reviews.map(c => c.data.revision),first.reviews.map(r => r.revision))
  assert.notEqual(first.reviews[0].revision,first.reviews[1].revision)
  assert.deepEqual(reviews.map(c => c.data.files.find(f => f.path === 'app.js').text),[broken,repaired])
  assert.equal(reviews[0].data.checks.find(c => c.name === 'app.js').ok,false)
  const htmlCheck = first.proposal.checks.find(c => c.name === 'index.html')
  assert.equal(htmlCheck.items.find(i => i.kind === 'assets')?.matched,1)
  assert.equal(first.proposal.files.find(f => f.name === 'index.html').patch,'Add File')
  assert.equal(first.proposal.files.find(f => f.name === 'app.js').patch,'Update File')
  assert.throws(() => command('approve',{...approval(first),revision:first.reviews[0].revision}),/审批|版本/)
  assert.deepEqual(fs.readdirSync(path),[])
  const one = await accept(first)
  assert.equal(fs.readFileSync(join(path,'index.html'),'utf8'),initial)
  const before = fs.statSync(join(path,'app.js')).ino

  await rt.close()
  rt = new Runtime(config)
  assert.equal(command('open',{path,client}).thread,thread)
  assert.equal(rt.store.thread(thread).manager,manager)
  const second = await send(thread,requests.second)
  assertReview(second)
  assert.equal(second.session,first.session)
  assert.equal(second.reviews.length,1)
  assert.equal(second.proposal.files.length,1)
  assert.equal(second.proposal.files[0].patch,'Update File')
  assert.equal(fs.readFileSync(join(path,'index.html'),'utf8'),initial)
  const two = await accept(second)
  assert.equal(fs.readFileSync(join(path,'index.html'),'utf8'),updated)
  assert.equal(fs.statSync(join(path,'app.js')).ino,before)
  const history = memoryHistory(rt.store.thread(thread))
  assert.deepEqual(history.map(m => [m.text,m.active,m.client,m.revision,m.cursor]),[
    [facts[0],false,client,one.verified.revision,one.answer],
    [facts[1],true,client,two.verified.revision,two.answer]
  ])

  const refused = await send(thread,requests.reject)
  assertReview(refused)
  command('reject',approval(refused))
  assert.equal(rt.store.batch(refused.id).state,'rejected')
  assert.throws(() => command('approve',approval(refused)),/审批|结束/)
  const failed = await send(thread,requests.fail)
  assert.equal(failed.state,'blocked',failed.error)
  assert.equal(failed.reviews.at(-1)?.verdict,'return')
  assert.match(failed.error,/返工未改变文件版本/)
  for (const b of [refused,failed]) assert.equal(rt.store.publication(b.id),undefined)
  assert.equal(fs.readFileSync(join(path,'index.html'),'utf8'),updated)
  assert.equal(fs.readFileSync(join(path,'app.js'),'utf8'),repaired)
  assert.deepEqual(memoryHistory(rt.store.thread(thread)),history)
  assert.equal(calls.filter(c => c.step === 'close').length,2)
  for (const [b,expected] of [[one,initial],[two,updated]]) {
    const item = await handleOutputs(rt.store,{op:'output-text',thread,batch:b.id,revision:b.verified.revision,name:'index.html'})
    assert.equal(item.text,expected)
  }

  for (const kind of ['version','policy/Add File','policy/Update File','policy/reader','policy/node:test',
    'Add File','Update File','reader','server','command/exec/read','command/exec/html','command/exec/syntax',
    'command/exec/node:test','syntax-error','fs/readFile','diff']) assert.ok(executions[kind] > 0,'缺少真实执行证据 ' + kind)
  assert.equal(executions['policy/Add File'],executions['Add File'])
  assert.equal(executions['policy/Update File'],executions['Update File'])
  assert.equal(executions['policy/syntax'],executions['command/exec/syntax'] + executions['syntax-error'])
  assert.equal(executions['policy/reader'],executions.reader)
  assert.ok(homes.size>=4)
  for (const home of homes) {
    assert.equal(fs.existsSync(join(home,'config','auth.json')),false)
    assert.equal(fs.existsSync(join(home,'config','sessions')),false)
  }
  assert.deepEqual(denied,[])
  assert.deepEqual(fs.readdirSync(homedir()),[])
  assert.equal(fs.fsyncSync,fsync)
  assert.ok(paths.read.has(bundled),'未核对封装文件')
  assert.ok(paths.write.has(dbFile),'未核对临时 Runtime 的数据库')
  console.log(JSON.stringify({version,executions,verified:[one,two].map(b => b.verified.revision.slice(0,16)),
    paths:{read:paths.read.size,write:paths.write.size,denied:denied.length}}))
} finally { await rt.close() }
