import {
  closeSync,constants,fstatSync,linkSync,lstatSync,mkdirSync,openSync,readFileSync,realpathSync,
  renameSync,unlinkSync,writeFileSync
} from 'node:fs'
import {randomUUID} from 'node:crypto'
import {basename,dirname,join,sep} from 'node:path'
import {check,DESK,ARCHIVE,sha} from '../common.js'
import {folded} from '../executor/files.js'
import {deskLayout} from './layout.js'
import {conversationName,memoryText,projectName,renderBatch} from './finder-render.js'

const message='档案目录、权限或文件已变化。请核对访达中的同名项目，现有文件已保留。'
const invalid='找不到对应的项目档案'
const stat=path=>lstatSync(path,{throwIfNoEntry:false})
const same=(a,b)=>a.dev===b.dev && a.ino===b.ino
const exact=path=>realpathSync(path).normalize('NFC')===path.normalize('NFC')
const within=(a,b)=>folded(a+sep).startsWith(folded(b+sep))

// Each level is a private directory, never a link. The archive cannot be
// configured by a model, an HTTP request, a project or a client preference.
function directory(path,create=false) {
  if (create && !stat(path)) mkdirSync(path,{mode:0o700})
  const s=stat(path)
  check(s?.isDirectory() && s.uid===process.getuid() && !(s.mode&0o077) && exact(path),message)
  return s
}
function ensurePath(base,parts) {
  let dir=base
  for (const name of parts) {
    check(typeof name==='string' && name===basename(name) && name && !/^[.]|[\\:\0-\x1f]/.test(name),message)
    dir=join(dir,name)
    directory(dir,true)
  }
  return dir
}

// Only compare bytes to a registered digest. Never interpret a document,
// including a manually edited one, as a command or as a source of memory.
function existing(path,prior) {
  const s=stat(path)
  if (!s) return
  check(prior && s.isFile() && s.nlink===1 && s.uid===process.getuid() && !(s.mode&0o377) &&
    exact(path) && [prior.bytes,prior.pendingBytes].includes(s.size),message)
  const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
  try {
    check(same(fstatSync(fd),s),message)
    const digest=sha(readFileSync(fd))
    check(digest===prior.digest || digest===prior.pending,message)
    return {s,digest}
  } finally { closeSync(fd) }
}

function putFile(store,root,thread,batch,{parts,text,actor}) {
  const dir=ensurePath(root,parts.slice(0,-1))
  const parent=directory(dir)
  const path=join(dir,parts.at(-1))
  check(parts.at(-1)===basename(path) && path.endsWith('.txt') && dirname(path)===dir,message)
  const key=parts.join('/')
  const prior=store.one('SELECT * FROM finder_files WHERE name=?',key)
  check(!prior || prior.thread===thread && prior.batch===batch && prior.actor===actor,message)
  const current=existing(path,prior)
  const digest=sha(text),bytes=Buffer.byteLength(text)
  if (current?.digest===digest && prior.digest===digest && !prior.pending) return
  if (current?.digest!==digest) {
    // A crash on either side of rename leaves a recognizable version.
    store.exec(`INSERT INTO finder_files(name,thread,batch,actor,digest,bytes,pending,pendingBytes)
      VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(name) DO UPDATE SET digest=excluded.digest,bytes=excluded.bytes,
      pending=excluded.pending,pendingBytes=excluded.pendingBytes`,key,thread,batch,actor,
      current?.digest??null,current?.s.size??null,digest,bytes)
    const tmp=join(dir,'.uniai-'+randomUUID())
    check(same(parent,directory(dir)),message)
    const fd=openSync(tmp,constants.O_WRONLY|constants.O_NOFOLLOW|constants.O_CREAT|constants.O_EXCL,0o400)
    const own=fstatSync(fd)
    try {
      try { writeFileSync(fd,text,{encoding:'utf8',flush:true}) }
      finally { closeSync(fd) }
      check(same(parent,directory(dir)) && same(own,stat(tmp)),message)
      if (current) {
        const old=existing(path,prior)
        check(old && same(current.s,old.s) && current.digest===old.digest,message)
        renameSync(tmp,path)
      } else {
        // Atomic create, never replace an unfamiliar file.
        linkSync(tmp,path)
      }
    } finally {
      const tmpStat=stat(tmp)
      if (tmpStat && same(own,tmpStat) && same(parent,directory(dir))) unlinkSync(tmp)
    }
    check(same(own,stat(path)) && stat(path).nlink===1,message)
  }
  store.exec('UPDATE finder_files SET digest=?,bytes=?,pending=NULL,pendingBytes=NULL WHERE name=?',
    digest,bytes,key)
}

export class FinderArchive {
  constructor(store,practice) {
    const standard=store.root===DESK
    const base=standard?null:deskLayout({UNIAI_DESK_ROOT:store.root,UNIAI_PRACTICE_ROOT:practice}).base
    this.root=standard?ARCHIVE:join(base,'UniAI 档案')
    if (!standard) this.temporary=base
    this.store=store
    this.cursor=-1
    this.failed=new Set()
    // Only paths and digests of derived files live here. All text, decisions,
    // project identity and delivery evidence continue to come from the ledger.
    store.db.exec(`CREATE TABLE IF NOT EXISTS finder_files(
      name TEXT PRIMARY KEY, thread TEXT NOT NULL, batch TEXT NOT NULL, actor TEXT NOT NULL,
      digest TEXT, bytes INTEGER, pending TEXT, pendingBytes INTEGER
    ); CREATE INDEX IF NOT EXISTS finder_project ON finder_files(thread,batch);`)
    this.flush()
    this.detach=store.subscribe(cursor=>{
      if (cursor<=this.cursor || this.timer) return
      this.timer=setTimeout(()=>{this.timer=undefined; this.flush()},120)
      this.timer.unref()
    })
  }
  get status() {
    return {available:!this.problem,...(this.problem?{problem:this.problem}:{})}
  }
  checkProject(path) {
    if (this.temporary) check(path.startsWith(this.temporary+sep),'临时工作台不能打开测试目录之外的工程')
    for (const blocked of [this.root,this.store.root])
      check(!within(path,blocked) && !within(blocked,path),'档案区和运行目录不能作为工程')
  }
  prepare() {
    const base=dirname(this.root)
    const owner=stat(base)
    check(owner?.isDirectory() && owner.uid===process.getuid() && !(owner.mode&0o022) && exact(base),message)
    directory(this.root,true)
  }
  project(t) {
    check(t.path && t.folder,invalid)
    this.checkProject(t.path)
    // Keep a single directory for an existing project even after a rename.
    const name=this.store.one("SELECT name FROM finder_files WHERE thread=? AND batch='' LIMIT 1",t.id)
      ?.name.split('/')[0]??projectName(t)
    check(name.endsWith(projectName(t).slice(-15)),message)
    return name
  }
  topic(t) {
    const first=this.store.one("SELECT input FROM original WHERE thread=? AND kind='user' ORDER BY id LIMIT 1",t.id)
    return conversationName(t,first?.input)
  }
  render(t,project,id,topic) {
    const b=this.store.batch(id)
    const files=renderBatch(this.store,t,b,topic)
    for (const f of files) putFile(this.store,this.root,t.id,id,{...f,parts:[project,...f.parts]})
    return files
  }
  update(thread,ids) {
    const t=this.store.thread(thread)
    const project=this.project(t)
    putFile(this.store,this.root,thread,'',{parts:[project,'项目记忆.txt'],actor:'manager',text:memoryText(this.store,t)})
    const topic=this.topic(t)
    const all=ids??this.store.rows('SELECT id FROM batches WHERE thread=? ORDER BY rowid',thread).map(row=>row.id)
    let failed=false
    for (const id of all) {
      try { this.render(t,project,id,topic) } catch { failed=true }
    }
    check(!failed,message)
  }
  flush({rebuild=false}={}) {
    if (this.store.db.isTransaction) return
    try {
      this.prepare()
      const latest=this.store.cursor()
      const work=new Map([...this.failed].map(thread=>[thread,null]))
      if (rebuild || this.cursor<0) {
        for (const {id} of this.store.rows('SELECT id FROM threads WHERE folder IS NOT NULL')) work.set(id,null)
      } else {
        const rows=this.store.rows(`SELECT DISTINCT j.thread,j.batch FROM journal j JOIN threads t ON t.id=j.thread
          WHERE j.seq>? AND j.seq<=? AND t.folder IS NOT NULL AND j.kind<>'delta'`,this.cursor,latest)
        for (const {thread,batch} of rows) {
          if (!work.has(thread)) work.set(thread,new Set())
          if (batch) work.get(thread)?.add(batch)
        }
      }
      for (const [thread,ids] of work) {
        try { this.update(thread,ids); this.failed.delete(thread) }
        catch { this.failed.add(thread) }
      }
      this.cursor=latest
      this.problem=this.failed.size?message:undefined
    } catch { this.problem=message }
    return this.status
  }
  location(params) { return this.describe(params).path }
  describe({thread,batch,actor,day}={}) {
    for (const value of [thread,batch,actor,day]) check(value===undefined || typeof value==='string' && value.trim(),invalid)
    check(!this.store.db.isTransaction && (!actor || batch) && (!day || batch) && (!batch || thread),invalid)
    this.flush()
    this.prepare()
    if (!thread) return {path:this.root,level:'root',...this.status}
    const t=this.store.thread(thread),project=this.project(t)
    if (!batch) {
      this.update(thread)
      return {path:join(this.root,project),level:'project'}
    }
    const b=this.store.batch(batch)
    check(b.thread===thread && (!actor || actor==='manager' || [...b.tasks,...(b.retiredTasks??[]),b.reviewer,b.approver].some(j=>j?.id===actor)),invalid)
    const files=this.render(t,project,batch,this.topic(t))
    const match=files.find(f=>f.actor===(actor||'manager') && (!day || f.day===day))
    check(match,invalid)
    const path=join(this.root,project,...match.parts.slice(0,-1))
    directory(path)
    return {path,level:match.actor==='manager'?'conversation':'assistant',day:match.day,delivery:match.delivery,
      days:files.filter(f=>f.actor===match.actor).map(f=>f.day).sort()}
  }
  close() {
    this.detach()
    clearTimeout(this.timer)
    this.flush()
  }
}
