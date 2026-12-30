import test from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {DatabaseSync} from 'node:sqlite'
import {spawn} from 'node:child_process'
import {lstatSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,writeFileSync,realpathSync,rmSync} from 'node:fs'
import {dirname,join,sep} from 'node:path'
import {RUNTIME} from '../../src/common.js'
import {managedCodex} from '../../src/managed-codex.js'
import {Peer,clientError} from '../../src/providers/peer.js'
import {createNativeRoot,bindNativeRoot,resumeNativeRoot,ownsNativeSession,
  nativeInvocation} from '../../src/providers/native-isolation.js'
import {offlineProfile} from './native-sandbox-fixture.js'

// No discovery through PATH, native apps, account APIs or existing profiles.
// Both account roots are fresh, even when the same test is run twice.
const managed=join(RUNTIME,'codex/darwin-arm64/CodexCLI.app/Contents/MacOS/codex')
const methods=new Set(['initialize','thread/start','thread/resume','thread/list','thread/loaded/list','thread/inject_items','thread/read','thread/name/set'])

function launchSpec(handle) {
  const binary=managedCodex()
  assert.ok(binary===managed && realpathSync(binary)===managed,'只允许受管目录中固定的官方程序')
  assert.equal(handle.zone,'test')
  assert.equal(handle.client,'codex')
  const {cwd,env}=nativeInvocation(handle)
  assert.ok(cwd===handle.cwd && env.HOME===handle.home && env.CFFIXED_USER_HOME===handle.home &&
    env.CODEX_HOME===handle.config && env.CODEX_SQLITE_HOME===handle.sqlite && env.TMPDIR===handle.tmp)
  for (const [name,value] of Object.entries(env)) {
    if (name==='LANG') continue
    assert.ok(/^(HOME|CFFIXED_USER_HOME|TMPDIR|CODEX_HOME|CODEX_SQLITE_HOME|SQLITE_HOME|XDG_(CONFIG|CACHE|DATA|STATE)_HOME|XDG_RUNTIME_DIR)$/.test(name))
    assert.ok(value.startsWith(handle.root+sep),'环境变量必须只指向当前合成账号')
  }
  const profile=offlineProfile(handle,binary)
  const args=['-p',profile,binary,
    '-c','cli_auth_credentials_store="file"','-c','mcp_oauth_credentials_store="file"',
    '-c','check_for_update_on_startup=false','-c','analytics.enabled=false','-c','feedback.enabled=false',
    '-c','web_search="disabled"','app-server','--stdio']
  assert.equal(env.SQLITE_HOME,handle.sqlite)
  return {args,cwd,env}
}

function explain(value) {
  return clientError(String(value).replaceAll(managed,'<managed>').replace(/\/Users\/[^\s"'<>]+/g,'<user>')
    .replace(/\/private\/tmp\/[^\s"'<>]+/g,'<fixture>').replace(/\b[a-f\d-]{32,}\b/ig,'<id>'))
}

async function withServer(handle,work) {
  const {args,cwd,env}=launchSpec(handle)
  const child=spawn('/usr/bin/sandbox-exec',args,{cwd,env,stdio:['pipe','pipe','pipe']})
  const exited=new Promise(resolve=>child.once('close',(code,signal)=>resolve({code,signal})))
  let diagnostics='',unexpected=false,failed=false,phase='launch'
  child.stderr.on('data',chunk=>{diagnostics=(diagnostics+chunk).slice(0,2000)})
  const peer=new Peer(child,'codex')
  peer.onDenied=()=>{unexpected=true}
  peer.notify=method=>{if (method.startsWith('turn/')) unexpected=true}
  const rpc=(method,params)=>{
    phase=method
    assert.ok(methods.has(method),'本验收只允许空会话与索引操作')
    return peer.rpc(method,params,15000)
  }
  try {
    await rpc('initialize',{clientInfo:{name:'uniai_managed_test',version:'1.0.0'},capabilities:{experimentalApi:true}})
    peer.send({method:'initialized'})
    return await work(rpc,cwd)
  } catch (error) {
    failed=true
    const summary=explain(error?.message??error)
    const status=child.signalCode??child.exitCode
    const files=[handle.config,handle.sqlite,handle.tmp].map(path=>readdirSync(path).length)
    throw new Error(phase+' · '+summary+' · 隔离根文件数 '+files.join('/')+
      (status!=null?' · 退出 '+status:'')+(diagnostics?' · '+explain(diagnostics):''))
  } finally {
    // Close by EOF. Always await native shutdown before another process opens
    // the same root, including on failures and timeouts.
    child.stdin.end()
    const timer=setTimeout(()=>child.kill('SIGKILL'),6000)
    const {code,signal}=await exited
    clearTimeout(timer)
    assert.ok(!unexpected,'空会话测试不得请求工具或发起回合')
    if (!failed) assert.ok(code===0 && !signal,'App Server 未正常关闭')
  }
}

async function indexes(rpc,expected,loaded) {
  // Every server is confined to one new profile. Do not use a cwd filter:
  // filtering could conceal a second account in an incorrectly shared index.
  const active=await rpc('thread/loaded/list',{limit:16})
  const sourceKinds=['cli','vscode','exec','appServer','subAgent','subAgentReview',
    'subAgentCompact','subAgentThreadSpawn','subAgentOther','unknown']
  const saved=await rpc('thread/list',{limit:16,archived:false,sourceKinds,modelProviders:[]})
  for (const index of [active,saved]) assert.ok(Array.isArray(index.data) && !index.nextCursor)
  assert.ok(active.data.length===(loaded?1:0) && active.data.every(id=>id===expected),'活动索引出现不属于本根的会话')
  assert.ok(saved.data.length<=1 && saved.data.every(row=>expected && row.id===expected),'持久索引出现不属于本根的会话')
  return saved.data.length
}
const settings=cwd=>({cwd,approvalPolicy:'never',sandbox:'read-only',modelProvider:'openai',persistExtendedHistory:true})
function assertEmpty(result,cwd) {
  assert.ok(typeof result?.thread?.id==='string' && result.thread.id.length>0)
  assert.ok(!result.thread.turns || result.thread.turns.length===0,'合成会话必须为空')
  assert.ok(!result.cwd || result.cwd===cwd)
  assert.ok(!result.sandbox || (result.sandbox.type==='readOnly' && !result.sandbox.networkAccess))
  assert.ok(!result.thread.path || result.thread.path.startsWith(dirname(cwd)+sep),'原生会话存储路径超出合成根')
}
async function resume(rpc,cwd,id) {
  try {
    const result=await rpc('thread/resume',{...settings(cwd),threadId:id,excludeTurns:true})
    assertEmpty(result,cwd)
    assert.ok(result.thread.id===id,'恢复返回了另一条会话')
    return true
  } catch (error) {
    // Busy writers, login errors, timeouts and generic RPC rejections are
    // never evidence of isolation or of a non-persisted empty thread.
    if (error.nativeInvalid && error.code===-32600 &&
        error.message==='CODEX -32600 no rollout found for thread id '+id) return false
    throw error
  }
}

function databases(handle) {
  nativeInvocation(handle)
  assert.ok(!readdirSync(handle.config).includes('auth.json'),'测试不得产生身份凭据')
  const files=readdirSync(handle.sqlite).filter(name=>/\.sqlite$/.test(name))
  return files.map(name=>{
    const stat=lstatSync(join(handle.sqlite,name))
    assert.ok(stat.isFile() && stat.nlink===1,'SQLite 索引必须是各自独立的普通文件')
    return [stat.dev,stat.ino].join('/')
  })
}

test('受管官方 App Server 双根隔离与合成历史重启留存',{skip:process.platform!=='darwin'||process.arch!=='arm64',timeout:150000},async t=>{
  const temp=mkdtempSync('/private/tmp/uniai-managed-native-')
  t.after(()=>rmSync(temp,{recursive:true,force:true}))
  const records=[]
  for (const account of ['A','B']) {
    const root=join(temp,account)
    mkdirSync(root,{mode:0o700})
    const scope={zone:'test',root,client:'codex',project:'same-synthetic-project',role:'manager'}
    const handle=createNativeRoot(scope)
    for (const dir of [handle.home,handle.config,handle.sqlite,handle.cwd,handle.tmp])
      assert.equal(readdirSync(dir).length,0)
    const previous=await withServer(handle,async (rpc,cwd)=>{
      assert.equal(await indexes(rpc,null,false),0)
      let result
      try {result=await rpc('thread/start',{...settings(cwd),ephemeral:false})}
      catch (error) {
        // A failure to synchronize device policy is NOT evidence of an
        // empty rollout. Verify the independent roots, then report it.
        if (error.code!==-32600 || !error.message.endsWith('Failed to synchronize managed preferences')) throw error
        assert.equal(await indexes(rpc,null,false),0)
        return null
      }
      assertEmpty(result,cwd)
      const {id}=result.thread
      await indexes(rpc,id,true)
      const marker='uniai-offline-'+account+'-synthetic-record'
      await rpc('thread/inject_items',{threadId:id,items:[
        {type:'message',role:'user',content:[{type:'input_text',text:marker}]}
      ]})
      await rpc('thread/name/set',{threadId:id,name:marker})
      return {id,marker,nativeProof:bindNativeRoot(handle,id)}
    })
    records.push({scope,handle,previous})
  }
  const [a,b]=records.map(({handle})=>databases(handle))
  assert.ok(a.length && b.length && a.every(file=>!b.includes(file)),'两个独立根必须生成互不共享的 SQLite 索引')
  t.diagnostic('首次启动 2 · 空索引 2 · 独立 SQLite 文件数 '+a.length+' / '+b.length+' · 模型回合 0')
  if (records.some(record=>!record.previous)) {
    assert.ok(records.every(record=>!record.previous),'两根托管策略初始化结果不一致')
    await t.test('重新打开两个独立空根，不会产生会话记录或凭据',async ()=>{
      for (const {handle} of records) {
        await withServer(handle,async rpc=>assert.equal(await indexes(rpc,null,false),0))
        assert.ok(databases(handle).length)
      }
    })
    assert.fail('两根 thread/start 均返回 -32600 Failed to synchronize managed preferences。未创建会话，未验证原生恢复或跨根拒绝。')
  }
  assert.ok(records[0].previous.id!==records[1].previous.id,'两个根不能共享原生会话')
  let resumed=0,indexed=0,sqlite=0
  for (const {handle,previous} of records) {
    const state=readdirSync(handle.sqlite).find(name=>/^state_\d+\.sqlite$/.test(name))
    assert.ok(state)
    const database=new DatabaseSync(join(handle.sqlite,state),{readOnly:true})
    try {
      const ids=database.prepare('SELECT id FROM threads').all().map(item=>item.id)
      t.diagnostic('原生状态库中本根线程数 '+ids.length)
      assert.ok(ids.length===1 && ids[0]===previous.id,'本根索引必须精确对应本根记录')
    } finally { database.close() }
  }
  for (const [i,{scope,handle,previous}] of records.entries()) {
    const other=records[1-i].previous
    assert.ok(ownsNativeSession(scope,previous) && !ownsNativeSession(scope,other))
    assert.throws(()=>resumeNativeRoot(scope,other),error=>error.isolationBlocked===true)
    const restored=resumeNativeRoot(scope,previous)
    assert.ok(restored.root===handle.root)
    await withServer(restored,async (rpc,cwd)=>{
      const count=await indexes(rpc,previous.id,false)
      const exact=await rpc('thread/list',{includedThreadIds:records.map(r=>r.previous.id),limit:16,sourceKinds:['appServer','cli','vscode','exec','unknown'],modelProviders:[]})
      t.diagnostic('列表数量 '+count+' · 指定 ID '+exact.data.length)
      assert.ok(!exact.nextCursor && exact.data.every(item=>item.id===previous.id))
      indexed+=exact.data.length
      assert.equal(await resume(rpc,cwd,other.id),false,'另一根不得恢复此原生编号')
      assert.equal(await indexes(rpc,previous.id,false),count,'跨根请求不得改变索引')
      const found=await resume(rpc,cwd,previous.id)
      if (found) {
        const read=await rpc('thread/read',{threadId:previous.id,includeTurns:true})
        // Injected history need not be displayed as a generated turn. Check
        // the exact fresh rollout identified by this restricted App Server.
        const file=read.thread.path
        assert.ok(typeof file==='string' && file.startsWith(join(handle.config,'sessions')+sep) &&
          realpathSync(file)===file && file.endsWith(previous.id+'.jsonl') && lstatSync(file).isFile() &&
          lstatSync(file).nlink===1 && lstatSync(file).size<1024*1024)
        const evidence=readFileSync(file,'utf8')
        assert.ok(read.thread.id===previous.id && evidence.includes(previous.marker) &&
          !evidence.includes(other.marker),'未找回本根合成原文或引入了其他根的记录')
        resumed++
      }
      else assert.equal(count,0,'有持久索引却无法恢复同根会话')
      await indexes(rpc,previous.id,found)
    })
    if (databases(handle).length) sqlite++
  }
  t.diagnostic('合成根 2 · 合成记录 2 · 活跃索引 2 · 无回合列表记录 '+indexed+' · 同根恢复 '+resumed+
    ' · 跨根精确拒绝 2 · SQLite 根 '+sqlite+' · 模型回合 0')
  assert.ok(resumed===0 || resumed===2,'两次测试的重启结果不一致')
  assert.equal(resumed,2,'合成会话未能持久恢复')
  // No provider turn was submitted. The program distinguishes injected
  // context from a visible conversation. Check actual list rows separately.
  assert.equal(indexed,0,'仅注入的无回合内容不应出现在会话列表')
})

// The same three event kinds used by OpenAI's create_fake_rollout fixture.
// Only brand-new test profiles may be seeded. No originals are consulted.
function seed(handle,marker) {
  assert.equal(handle.zone,'test')
  nativeInvocation(handle)
  assert.deepEqual(readdirSync(handle.config),[])
  const id=randomUUID(), timestamp='2026-01-02T03:04:05.000Z'
  const dir=join(handle.config,'sessions','2026','01','02')
  mkdirSync(dir,{recursive:true,mode:0o700})
  const file=join(dir,'rollout-2026-01-02T03-04-05-'+id+'.jsonl')
  const rows=[
    ['session_meta',{id,session_id:id,timestamp,cwd:handle.cwd,originator:'codex',
      cli_version:'0.0.0',source:'cli',model_provider:'openai'}],
    ['response_item',{type:'message',role:'user',content:[{type:'input_text',text:marker}]}],
    ['event_msg',{type:'user_message',message:marker,kind:'plain'}]
  ]
  writeFileSync(file,rows.map(([type,payload])=>JSON.stringify({timestamp,type,payload})).join('\n')+'\n',
    {flag:'wx',mode:0o600})
  return {handle,id,marker,file}
}

test('官方列表从合成原文重建并分别恢复，第三个空根始终不可见',
  {skip:process.platform!=='darwin'||process.arch!=='arm64',timeout:100000},async t=>{
    const base=mkdtempSync('/private/tmp/uniai-managed-list-')
    t.after(()=>rmSync(base,{recursive:true,force:true}))
    function fresh(name) {
      const root=join(base,name)
      mkdirSync(root,{mode:0o700})
      return createNativeRoot({zone:'test',root,client:'codex',project:'project',role:'manager'})
    }
    const a=seed(fresh('a'),'test-source-A'), b=seed(fresh('b'),'test-source-B')
    const empty=fresh('empty')
    for (const round of [1,2]) {
      for (const [own,other] of [[a,b],[b,a]]) {
        await withServer(own.handle,async(rpc,cwd)=>{
          assert.equal(await indexes(rpc,own.id,false),1)
          const {data,nextCursor}=await rpc('thread/list',{limit:10})
          assert.ok(data.length===1 && !nextCursor && data[0].id===own.id && data[0].preview===own.marker)
          assert.ok(!JSON.stringify(data).includes(other.marker))
          assert.equal(await resume(rpc,cwd,other.id),false)
          assert.equal(await resume(rpc,cwd,own.id),true)
          assert.equal(await indexes(rpc,own.id,true),1)
        })
      }
      await withServer(empty,async (rpc,cwd)=>{
        for (const record of [a,b]) assert.equal(await resume(rpc,cwd,record.id),false)
        assert.equal(await indexes(rpc,null,false),0)
      })
      t.diagnostic('第 '+round+' 次启动 · 两个合成列表各 1 条，空白对照列表 0 条 · 跨目录恢复全部被拒绝')
    }
  })
