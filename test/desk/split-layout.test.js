import test from 'node:test'
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {cpSync,existsSync,lstatSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,
  realpathSync,renameSync,rmSync,rmdirSync,symlinkSync,unlinkSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {pathToFileURL} from 'node:url'
import {ROOT,directory} from '../../src/common.js'
import {Ledger} from '../../src/desk/ledger.js'
import {manifest,runtimeFiles,member,component,top} from '../../scripts/mac-payload.js'

const put=path=>mkdirSync(path,{recursive:true,mode:0o700})
async function fixture(t) {
  const base=mkdtempSync(join(realpathSync(tmpdir()),'uniai-3-'))
  t.after(()=>rmSync(base,{recursive:true,force:true}))
  const app=join(base,top),runtime=join(base,component),data=join(base,'UniAI-Data')
  const old=join(app,'.local'),origin=join(old,'desk'),db=join(data,'database')
  put(app)
  const install=()=>{
    for(const part of ['src','scripts','package.json'])cpSync(join(ROOT,part),join(app,part),{recursive:true})
  }
  install()
  const get=name=>import(pathToFileURL(join(app,'src',name+'.js')))
  const cli=(...args)=>spawnSync(process.execPath,args,{cwd:app,encoding:'utf8',
    env:{HOME:base,PATH:'/usr/bin:/bin',LANG:'en_US.UTF-8'},timeout:15000})
  const run=(...args)=>cli('scripts/migrate-layout.js',...args)
  const start=()=>cli('--input-type=module','-e',
    "import {prepareInstallation} from './src/installation.js';prepareInstallation()")
  return {base,app,runtime,data,old,origin,db,get,install,run,start}
}
async function legacy(t) {
  const paths=await fixture(t)
  const {base,app,old,origin,data,db,get}=paths
  const {registerInstallation}=await get('installation')
  const {createNativeRoot,bindNativeRoot}=await get('providers/native-isolation')
  put(db)
  registerInstallation(origin)
  const scope={zone:'live',client:'grok',root:db,project:'subscription',role:'account'}
  const account=createNativeRoot(scope),aid='fixture-login'
  const login={id:aid,nativeProof:bindNativeRoot(account,aid)}
  const actorScope={...scope,project:'a',role:'manager'}
  const actor=createNativeRoot(actorScope)
  const role={id:'fixture-role',nativeProof:bindNativeRoot(actor,'fixture-role')}
  const example=join(data,'practice','练习-aaa')
  const project=join(base,'example')
  put(example)
  put(project)
  writeFileSync(join(project,'manual.txt'),'保持原样')
  const store=new Ledger(db)
  store.db.exec('CREATE TABLE native_accounts(client TEXT PRIMARY KEY, id TEXT, proof TEXT, identity TEXT, paused INTEGER)')
  store.exec("INSERT INTO native_accounts VALUES('grok',?,?,'synthetic',0)",aid,login.nativeProof)
  for(const [id,path,practice] of [['a',example,true],['b',project,false]]) {
    store.exec('INSERT INTO threads VALUES(?,?,1,?)',id,directory(path),JSON.stringify({
      id,practice,path:practice?join(old,'practice','练习-aaa'):path}))
  }
  store.exec("INSERT INTO sessions VALUES('a','manager','grok',?)",JSON.stringify(role))
  store.exec("INSERT INTO original(thread,kind,input) VALUES('a','user','离线虚构原文')")
  store.close()
  const archive=join(app,'UniAI 档案')
  put(archive)
  writeFileSync(join(archive,'sample.txt'),'档案')
  const ids=[data,db,account.config,actor.config,archive,example].map(directory)
  // Recreate the previous physical layout with the same blank, registered
  // fixture roots. There is no vendor account, token or native client.
  const tag=login.nativeProof.split('.')[1]
  const roots=join(data,'accounts','grok')
  renameSync(join(roots,tag),join(data,'sessions','live','grok',tag))
  rmdirSync(roots)
  rmdirSync(join(data,'accounts'))
  unlinkSync(join(data,'.uniai-layout.json'))
  renameSync(join(data,'sessions'),join(data,'native'))
  renameSync(db,join(data,'desk'))
  writeFileSync(join(data,'old-proof'),'fixture only')
  renameSync(data,old)
  return {...paths,ids,scope,login,actorScope,role,example,project}
}

test('迁移保留账号与角色归属、原文和工程身份，替换软件后仍能继续',async t=>{
  const f=await legacy(t)
  const {data,db,app,runtime,old,origin,project,scope,actorScope,login,role,example,run,start,get}=f
  const review=run('--check')
  assert.equal(review.status,0,review.stderr)
  assert.ok(!existsSync(data)&&!existsSync(runtime)&&existsSync(origin))
  assert.notEqual(start().status,0)
  const r=run()
  assert.equal(r.status,0,r.stderr)
  const result=JSON.parse(r.stdout)
  assert.deepEqual([result.accounts,result.roles,result.threads,result.exercises],[1,1,2,1])
  assert.ok(!existsSync(old)&&!existsSync(join(app,'UniAI 档案')))
  assert.equal(readFileSync(join(data,'history','old-proof'),'utf8'),'fixture only')
  assert.equal(readFileSync(join(data,'projects','sample.txt'),'utf8'),'档案')
  renameSync(app,app+'-retired')
  put(app)
  f.install()
  const restart=start()
  assert.equal(restart.status,0,restart.stderr)
  const {resumeNativeRoot,ownsNativeSession}=await get('providers/native-isolation')
  const a=resumeNativeRoot(scope,login),m=resumeNativeRoot(actorScope,role)
  assert.deepEqual([data,db,a.config,m.config,join(data,'projects'),example].map(directory),f.ids)
  assert.ok(a.config.startsWith(join(data,'accounts','grok')+'/'))
  assert.ok(m.config.startsWith(join(data,'sessions','live','grok')+'/'))
  assert.equal(ownsNativeSession(scope,role),false)
  assert.equal(ownsNativeSession({...actorScope,project:'b'},role),false)
  const store=new Ledger(db,{readOnly:true})
  try {
    assert.equal(store.thread('a').path,example)
    assert.equal(store.thread('b').path,project)
    assert.equal(store.one('SELECT input FROM original').input,'离线虚构原文')
  } finally { store.close() }
  assert.equal(readFileSync(join(project,'manual.txt'),'utf8'),'保持原样')
  const {chooseProject}=await get('executor/files')
  assert.equal(chooseProject(project).path,project)
  assert.ok(chooseProject(example).practice)
  for(const root of [app,f.base,runtime,data,db,a.config,m.config,join(data,'projects')])
    assert.throws(()=>chooseProject(root))
  assert.notEqual(run().status,0)
  assert.equal(start().status,0)
})

test('有服务、未结束任务、陌生数据或目标冲突时拒绝搬移',async t=>{
  const {origin,run,data,runtime,old}=await legacy(t)
  const sock=join(origin,'service.sock')
  writeFileSync(sock,'busy')
  assert.notEqual(run().status,0)
  unlinkSync(sock)
  const store=new Ledger(origin)
  store.exec("INSERT INTO batches VALUES('x','a',1,'approval','{}')")
  store.close()
  assert.notEqual(run().status,0)
  const db=new Ledger(origin)
  db.exec("UPDATE batches SET state='done'")
  db.close()
  put(runtime)
  assert.notEqual(run().status,0)
  rmdirSync(runtime)
  assert.ok(existsSync(old)&&!existsSync(data))
  put(data)
  writeFileSync(join(data,'other'),'other')
  assert.notEqual(run().status,0)
  assert.ok(existsSync(origin)&&!existsSync(runtime))
  assert.equal(readFileSync(join(data,'other'),'utf8'),'other')
})

test('归属核对失败，按逆序恢复目录与数据库，保留原有文件',async t=>{
  const {base,app,origin,old,data,runtime,run,ids}=await legacy(t)
  const db=new Ledger(origin)
  db.exec("UPDATE sessions SET doc=json_set(doc,'$.id','unrelated')")
  db.close()
  const r=run()
  assert.notEqual(r.status,0)
  assert.match(r.stderr,/无法确认独立客户端/)
  assert.ok(!existsSync(runtime)&&!existsSync(data)&&!existsSync(join(base,'.uniai-maintenance')))
  assert.equal(directory(old),ids[0])
  assert.equal(directory(origin),ids[1])
  assert.equal(directory(join(app,'UniAI 档案')),ids[4])
  const checked=new Ledger(origin,{readOnly:true})
  try{assert.equal(checked.thread('a').path,join(old,'practice','练习-aaa'))}finally{checked.close()}
  assert.ok(existsSync(join(old,'old-proof')))
})

test('全新安装仅在同级建立私有数据；拒绝链接、替换的数据库和未认领资料',async t=>{
  const {base,data,app,db,runtime,start}=await fixture(t)
  const fake=join(base,'target')
  put(fake)
  symlinkSync(fake,data)
  assert.notEqual(start().status,0)
  assert.deepEqual(readdirSync(fake),[])
  unlinkSync(data)
  put(data)
  writeFileSync(join(data,'unknown'),'不可覆盖')
  assert.notEqual(start().status,0)
  assert.ok(!existsSync(db))
  unlinkSync(join(data,'unknown'))
  assert.equal(start().status,0)
  assert.equal(start().status,0)
  for(const name of ['database','accounts','sessions','projects','practice','history'])
    assert.equal(lstatSync(join(data,name)).mode&0o777,0o700)
  assert.ok(!existsSync(join(app,'.local'))&&!existsSync(runtime))
  symlinkSync(fake,runtime)
  assert.notEqual(start().status,0)
  unlinkSync(runtime)
  renameSync(db,db+'-old')
  put(db)
  assert.notEqual(start().status,0)
})

test('两份发布清单互斥，不允许打包用户资料或 Grok 的可选安装',()=>{
  assert.ok(manifest.includes('src/installation.js')&&manifest.includes('scripts/migrate-layout.js'))
  assert.ok(runtimeFiles.every(name=>name.startsWith('codex/')))
  assert.equal(runtimeFiles.length,7)
  for(const name of manifest)assert.throws(()=>member(name,component))
  for(const name of runtimeFiles)assert.throws(()=>member(name,top))
  for(const name of ['../UniAI-Data/database/desk.sqlite','accounts','grok/2.0.31/grok','dist/old.zip','.local'])
    for(const scope of [top,component])assert.throws(()=>member(name,scope))
})
