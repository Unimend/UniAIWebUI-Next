// One-time, offline upgrade. No account material is opened, copied or
// refreshed. Rename whole directories on one volume so inode-bound native
// registrations remain valid. Refuse to merge two unrelated installations.
import {appendFileSync,lstatSync,mkdirSync,readdirSync,realpathSync,renameSync,
  rmdirSync,unlinkSync,writeFileSync} from 'node:fs'
import {DatabaseSync} from 'node:sqlite'
import {basename,join,relative} from 'node:path'
import {ROOT,INSTALL,LOCAL,RUNTIME,DESK,HISTORY,ARCHIVE,check,directory,sha} from '../src/common.js'
import {registerInstallation,privateDirectory,programDirectory,transition} from '../src/installation.js'
import {terminal} from '../src/desk/ledger.js'
import {resumeNativeRoot} from '../src/providers/native-isolation.js'
import {verifyPayload,codexTarget} from '../src/managed-codex.js'
import {build,grokHost,grokVersion,verifyHostTree} from '../src/providers/grok-runtime.js'
import {verifyGrokInstall} from '../src/providers/native-host.js'

process.umask(0o077)
const old=join(ROOT,'.local'),oldDesk=join(old,'desk'),oldArchive=join(ROOT,'UniAI 档案')
const vendor=join(ROOT,'vendor'),clients=join(old,'clients'),dist=join(ROOT,'dist')
const versions=join(RUNTIME,'releases'),previous=join(RUNTIME,'previous')
const sessions=join(LOCAL,'sessions'),accounts=join(LOCAL,'accounts')
const mark=join(LOCAL,'.uniai-layout.json'),receipt=join(HISTORY,'.layout-moves.jsonl')
const inspect=path=>lstatSync(path,{throwIfNoEntry:false})
const already='目标目录已有内容或存在未完成的迁移，未合并。'
const bad='原工作台目录或归属异常，无法迁移。'
const idle='请先完成或停止所有任务、登录和摘要，然后关闭 Next 网关及 Runtime。'
const vacant=path=>check(!inspect(path),already)
const stopped=root=>check(!inspect(join(root,'service.sock')),idle)
const key=path=>{
  const st=lstatSync(path,{bigint:true})
  check((st.isFile() || st.isDirectory()) && st.uid===BigInt(process.getuid()) &&
    realpathSync(path)===path && (!st.isFile() || st.nlink===1n),bad)
  return [st.dev,st.ino,st.birthtimeNs].join('/')
}
function database(root,readOnly) {
  for(const suffix of ['','-wal','-shm','-journal']) {
    const path=join(root,'desk.sqlite'+suffix)
    if(suffix && !inspect(path))continue
    key(path)
    check(lstatSync(path).isFile(),bad)
  }
  return new DatabaseSync(join(root,'desk.sqlite'),{readOnly})
}
const has=(db,name)=>!!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name)
function audit(db) {
  check(db.prepare('PRAGMA quick_check').get().quick_check==='ok',bad)
  check(db.prepare('SELECT DISTINCT state FROM batches').all().every(r=>terminal(r.state)) &&
    !db.prepare('SELECT 1 FROM resource_locks LIMIT 1').get() &&
    (!has(db,'stage_summary_jobs') ||
      !db.prepare("SELECT 1 FROM stage_summary_jobs WHERE state IN ('queued','running') LIMIT 1").get()),idle)
  return Object.fromEntries(['threads','batches','sessions','original','journal'].map(name=>
    [name,db.prepare('SELECT COUNT(*) AS n FROM '+name).get().n]))
}
function practice(db,move=false) {
  const rows=db.prepare("SELECT id,folder,json_extract(doc,'$.path') AS path FROM threads WHERE json_extract(doc,'$.practice')=1").all()
  for(const {id,folder,path} of rows) {
    check(typeof path==='string' && /^练习-[a-f0-9-]+$/.test(basename(path)) &&
      path===join(old,'practice',basename(path)),bad)
    const target=move?join(LOCAL,'practice',basename(path)):path
    check(directory(target)===folder,bad)
    if(move) check(db.prepare("UPDATE threads SET doc=json_set(doc,'$.path',?) WHERE id=? AND folder=? AND json_extract(doc,'$.path')=?")
      .run(target,id,folder,path).changes===1,bad)
  }
  return rows.length
}
function bindings(db) {
  const verify=(row,project,role)=>resumeNativeRoot({zone:'live',root:DESK,client:row.client,project,role},row)
  const logins=has(db,'native_accounts')?db.prepare('SELECT client,id,proof AS nativeProof FROM native_accounts').all():[]
  for(const login of logins)verify(login,'subscription','account')
  const roles=db.prepare("SELECT thread,actor,client,json_extract(doc,'$.id') AS id,json_extract(doc,'$.nativeProof') AS nativeProof FROM sessions WHERE client!='local' AND coalesce(json_extract(doc,'$.invalid'),0)=0").all()
  for(const row of roles)verify(row,row.thread,row.actor)
  return {accounts:logins.length,roles:roles.length}
}
function releases(path) {
  if(!inspect(path))return
  programDirectory(path)
  for(const name of readdirSync(path)) {
    check(/^UniAIWebUI-Next-darwin-arm64-[a-f0-9]{12}\.zip(?:\.sha256)?$/.test(name) || name==='.DS_Store',bad)
    key(join(path,name))
  }
}
function components() {
  const hosts=[]
  const codex=join(vendor,'codex'),grok=join(clients,'grok')
  if(inspect(vendor)) {
    programDirectory(vendor)
    check(readdirSync(vendor).every(name=>['codex','.DS_Store'].includes(name)),bad)
    if(inspect(codex)) {
      programDirectory(codex)
      verifyPayload(join(codex,codexTarget,'CodexCLI.app'))
    }
  }
  if(inspect(clients))privateDirectory(clients)
  if(inspect(grok)) {
    privateDirectory(grok)
    const dir=join(grok,grokVersion)
    privateDirectory(dir)
    check(readdirSync(grok).every(name=>[grokVersion,'.DS_Store'].includes(name)) &&
      readdirSync(dir).every(name=>['grok','.DS_Store'].includes(name)),bad)
    verifyGrokInstall(join(dir,'grok'))
  }
  const base=join(old,'native','live','grok')
  if(!inspect(base))return hosts
  privateDirectory(base)
  for(const owner of readdirSync(base).filter(name=>/^[a-f0-9]{64}$/.test(name))) {
    const identity=join(base,owner)
    privateDirectory(identity)
    for(const generation of readdirSync(identity).filter(name=>/^[a-f0-9]{32}$/.test(name))) {
      const rel=join('live','grok',owner,generation,'profile','home','.grok','runtime',build)
      const source=join(old,'native',rel)
      if(!inspect(source))continue
      verifyHostTree(source)
      check(inspect(grok),bad)
      hosts.push(rel)
    }
  }
  return hosts
}

function plan(readOnly) {
  vacant(transition)
  vacant(LOCAL)
  vacant(RUNTIME)
  programDirectory(INSTALL)
  programDirectory(ROOT)
  privateDirectory(old)
  privateDirectory(oldDesk)
  check(lstatSync(INSTALL).dev===lstatSync(old).dev && Buffer.byteLength(join(DESK,'service.sock'))<103,bad)
  if(!readOnly)stopped(oldDesk)
  for(const name of ['history','accounts','database','projects','sessions','.uniai-layout.json','.layout-moves.jsonl'])
    vacant(join(old,name))
  for(const path of [join(old,'practice'),join(old,'native'),oldArchive])if(inspect(path))privateDirectory(path)
  releases(dist)
  releases(join(old,'release-preview'))
  const db=database(oldDesk,true)
  try{
    const before=audit(db),exercises=practice(db)
    const hosts=components()
    return {before,exercises,hosts,running:!!inspect(join(oldDesk,'service.sock'))}
  } finally { db.close() }
}

function upgrade({before,exercises,hosts}) {
  const undo=[]
  let db,committed=false
  writeFileSync(transition,JSON.stringify({schema:2,app:basename(ROOT),before})+'\n',{flag:'wx',mode:0o600,flush:true})
  const guard=key(transition)
  function record(change) {
    check(key(transition)===guard,bad)
    appendFileSync(transition,JSON.stringify(change)+'\n',{flush:true})
  }
  function make(path) {
    vacant(path)
    record({create:relative(INSTALL,path)})
    mkdirSync(path,{mode:0o700})
    const id=key(path)
    undo.push(()=>{check(key(path)===id,bad);rmdirSync(path)})
  }
  function move(from,to) {
    const id=key(from)
    vacant(to)
    record({from:relative(INSTALL,from),to:relative(INSTALL,to),id})
    renameSync(from,to)
    undo.push(()=>{vacant(from);check(key(to)===id,bad);renameSync(to,from)})
    check(key(to)===id,bad)
  }
  try{
    stopped(oldDesk)
    make(RUNTIME)
    make(versions)
    make(previous)
    if(inspect(join(vendor,'codex')))move(join(vendor,'codex'),join(RUNTIME,'codex'))
    if(inspect(vendor))move(vendor,join(previous,'vendor'))
    if(inspect(join(clients,'grok')))move(join(clients,'grok'),join(RUNTIME,'grok'))
    if(inspect(dist))move(dist,join(versions,'legacy'))
    if(inspect(join(old,'release-preview')))move(join(old,'release-preview'),join(versions,'previews'))
    stopped(oldDesk)
    move(old,LOCAL)
    move(join(LOCAL,'desk'),DESK)
    stopped(DESK)
    if(inspect(join(LOCAL,'native')))move(join(LOCAL,'native'),sessions)
    else make(sessions)
    if(inspect(oldArchive))move(oldArchive,ARCHIVE)
    else make(ARCHIVE)
    if(!inspect(join(LOCAL,'practice')))make(join(LOCAL,'practice'))
    if(hosts.length) {
      for(const folder of ['host','host/.grok','host/.grok/runtime'])make(join(RUNTIME,'grok',grokVersion,folder))
      hosts.forEach((rel,i)=>{
        const source=join(sessions,rel)
        const target=i===0?grokHost:join(previous,'grok-host-'+i)
        move(source,target)
        verifyHostTree(target)
      })
    }
    make(accounts)
    for(const client of ['codex','gemini','grok']) {
      const tag=sha(JSON.stringify(['live',oldDesk,client,'subscription','account']))
      const path=join(sessions,'live',client,tag)
      if(!inspect(path))continue
      privateDirectory(path)
      make(join(accounts,client))
      move(path,join(accounts,client,tag))
    }
    make(HISTORY)
    for(const name of readdirSync(LOCAL)) {
      if(!['database','practice','sessions','projects','accounts','history'].includes(name))
        move(join(LOCAL,name),join(HISTORY,name))
    }
    record({create:relative(INSTALL,mark)})
    registerInstallation(oldDesk)
    const marker=key(mark)
    undo.push(()=>{check(key(mark)===marker,bad);unlinkSync(mark)})
    stopped(DESK)
    db=database(DESK,false)
    db.exec('BEGIN IMMEDIATE')
    const verified=bindings(db)
    check(practice(db,true)===exercises && JSON.stringify(audit(db))===JSON.stringify(before),bad)
    const result={...before,...verified,exercises,hosts:hosts.length}
    vacant(receipt)
    record({verified:result})
    db.exec('COMMIT')
    committed=true
    db.close()
    check(key(transition)===guard,bad)
    renameSync(transition,receipt)
    return result
  }catch(error) {
    // Keep the maintenance marker in place if even one inverse operation
    // cannot be verified. Never allow an empty replacement desk to start.
    if(committed)throw new Error('资料已提交，请检查迁移记录后恢复工作台。',{cause:error})
    try {
      if(db?.isTransaction)db.exec('ROLLBACK')
      db?.close()
      for(const fn of undo.reverse())fn()
      check(key(transition)===guard,bad)
      unlinkSync(transition)
    }catch{throw new Error('迁移中止，已保留维护标志和移动清单。请勿启动或覆盖目录。')}
    throw error
  }
}
check(process.argv.length===2 || (process.argv.length===3 && process.argv[2]==='--check'),
  '仅支持无参数迁移或 --check 检查。')
const preview=process.argv.length===3
const pending=plan(preview)
console.log(JSON.stringify(preview?{...pending,hosts:pending.hosts.length,readOnly:true}:upgrade(pending)))
