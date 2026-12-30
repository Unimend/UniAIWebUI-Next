import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { ownsBinding } from './client-roots.js'
import { check, directory, sha } from '../common.js'

export const uuid = () => randomUUID()
const encode = JSON.stringify
const unpack = row => row && JSON.parse(row.doc)
export const terminal = status => ['done', 'rejected', 'stopped', 'blocked', 'interrupted', 'conflict', 'memory-pending'].includes(status)

// This database belongs to the desk Runtime. The old fixture database is
// opened read-only by the separate viewer and never migrated here.
export class Ledger {
  watchers = new Set()
  wakePending = false

  constructor(root, {readOnly = false} = {}) {
    if (!readOnly) mkdirSync(root, { mode: 0o700, recursive: true })
    directory(root)
    this.root = root
    const file = join(root, 'desk.sqlite')
    if (readOnly) check(lstatSync(file).isFile(), '找不到本机验收存档')
    this.db = new DatabaseSync(file, {readOnly})
    if (readOnly) {
      this.db.exec('PRAGMA query_only=ON')
      return
    }
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=FULL;
      PRAGMA foreign_keys=ON;
      PRAGMA busy_timeout=3000;
      CREATE TABLE IF NOT EXISTS threads(
        id TEXT PRIMARY KEY, folder TEXT UNIQUE, updated INTEGER, doc TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS batches(
        id TEXT PRIMARY KEY, thread TEXT NOT NULL REFERENCES threads(id),
        created INTEGER, state TEXT NOT NULL, doc TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS timeline ON batches(thread,created);
      CREATE TABLE IF NOT EXISTS sessions(
        thread TEXT REFERENCES threads(id), actor TEXT, client TEXT, doc TEXT NOT NULL,
        PRIMARY KEY(thread,actor,client)
      );
      CREATE TABLE IF NOT EXISTS original(
        id INTEGER PRIMARY KEY, thread TEXT REFERENCES threads(id), batch TEXT REFERENCES batches(id),
        actor TEXT, kind TEXT, created INTEGER, input TEXT, output TEXT, meta TEXT
      );
      CREATE INDEX IF NOT EXISTS messages ON original(thread,id);
      CREATE INDEX IF NOT EXISTS by_batch ON original(batch,id);
      CREATE TABLE IF NOT EXISTS journal(
        seq INTEGER PRIMARY KEY, time INTEGER, thread TEXT, batch TEXT, kind TEXT, data TEXT
      );
      CREATE INDEX IF NOT EXISTS journal_thread ON journal(thread,seq);
      CREATE TABLE IF NOT EXISTS commands(
        key TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, result TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS publications(
        batch TEXT PRIMARY KEY REFERENCES batches(id), revision TEXT UNIQUE,
        state TEXT, doc TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS resource_locks(
        resource TEXT PRIMARY KEY, batch TEXT REFERENCES publications(batch)
      );
    `)
  }
  close() {
    this.watchers.clear()
    this.db.close()
  }
  one(sql, ...args) { return this.db.prepare(sql).get(...args) }
  rows(sql, ...args) { return this.db.prepare(sql).all(...args) }
  exec(sql, ...args) { return this.db.prepare(sql).run(...args) }
  lock(fn) {
    check(!this.db.isTransaction, '禁止重复进入事务')
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = fn()
      check(!result?.then, '事务内不能等待模型或网络')
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  // Commit deduplication and the state transition in the SAME transaction.
  // Side effects (client dispatch) start only for a newly accepted command.
  command(key, body, action) {
    check(typeof key === 'string' && /^[a-zA-Z0-9_-]{12,96}$/.test(key), '命令编号无效')
    const fingerprint = sha(encode(body))
    return this.lock(() => {
      const prior = this.one('SELECT * FROM commands WHERE key=?', key)
      if (prior) {
        check(prior.fingerprint === fingerprint, '命令编号与内容不符')
        return { ...JSON.parse(prior.result), replay: true }
      }
      const result = action()
      check(!result?.then, '命令受理不能等待异步调用')
      this.exec('INSERT INTO commands VALUES(?,?,?)', key, fingerprint, encode(result))
      return result
    })
  }

  threads() { return this.rows('SELECT doc FROM threads ORDER BY updated DESC,rowid DESC').map(unpack) }
  thread(id) {
    const found = unpack(this.one('SELECT doc FROM threads WHERE id=?', id))
    check(found, '找不到该对话')
    return found
  }
  byFolder(key) { return unpack(this.one('SELECT doc FROM threads WHERE folder=?', key)) }
  saveThread(t) {
    t.updated = Date.now()
    this.exec(`INSERT INTO threads VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET
      updated=excluded.updated,doc=excluded.doc`, t.id, t.folder ?? null, t.updated, encode(t))
  }
  batch(id) {
    const b = unpack(this.one('SELECT doc FROM batches WHERE id=?', id))
    check(b, '找不到该任务')
    return b
  }
  batches(thread, limit = 100, before = 9007199254740991) {
    return this.rows('SELECT doc FROM batches WHERE thread=? AND created<? ORDER BY created DESC,rowid DESC LIMIT ?',
      thread, before, limit).map(unpack).reverse()
  }
  page(thread, size, before) {
    const anchor=before && this.one('SELECT created,rowid FROM batches WHERE id=? AND thread=?',before,thread)
    check(!before || anchor,'历史记录不在此对话中')
    const rows=this.rows(`SELECT doc FROM batches WHERE thread=? AND (created,rowid)<(?,?)
      ORDER BY created DESC,rowid DESC LIMIT ?`,thread,anchor?.created ?? Number.MAX_SAFE_INTEGER,
      anchor?.rowid ?? Number.MAX_SAFE_INTEGER,size+1)
    return {records:rows.slice(0,size).map(unpack).reverse(),more:rows.length>size}
  }
  active(thread) {
    return this.batches(thread, 1).find(b => !terminal(b.state))
  }
  openJobs() {
    return this.rows("SELECT doc FROM batches WHERE state NOT IN ('done','rejected','stopped','blocked','interrupted','conflict','memory-pending')").map(unpack)
  }
  save(b, kind, data = {}) {
    b.updated = Date.now()
    if (terminal(b.state)) b.ended ??= b.updated
    this.exec(`INSERT INTO batches VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
      state=excluded.state,doc=excluded.doc`, b.id, b.thread, b.created, b.state, encode(b))
    return this.event(b.thread, b.id, kind, data)
  }
  session(thread, actor, client) {
    return unpack(this.one('SELECT doc FROM sessions WHERE thread=? AND actor=? AND client=?', thread, actor, client))
  }
  verifiedSession(thread,actor,client) {
    const record=this.session(thread.id,actor,client)
    return ownsBinding(this,thread,actor,client,record)?record:undefined
  }
  bind(thread, actor, client, record) {
    this.exec('INSERT OR REPLACE INTO sessions VALUES(?,?,?,?)', thread, actor, client, encode(record))
  }
  event(thread, batch, kind, data = {}) {
    const seq = this.exec('INSERT INTO journal(time,thread,batch,kind,data) VALUES(?,?,?,?,?)',
      Date.now(), thread, batch, kind, encode(data)).lastInsertRowid
    // lock() is synchronous. Read the committed maximum after the whole
    // transaction (including any rollback), never an uncommitted insert ID.
    if (this.watchers.size && !this.wakePending) {
      this.wakePending = true
      queueMicrotask(() => {
        this.wakePending = false
        if (!this.watchers.size) return
        const current = this.cursor()
        for (const wake of this.watchers) wake(current)
      })
    }
    return seq
  }
  subscribe(notify) {
    check(!this.db.isTransaction, '订阅必须在事务结束后开始')
    let last = this.cursor()
    const wake = cursor => {
      if (cursor <= last) return
      last = cursor
      try { notify(cursor) } catch { this.watchers.delete(wake) }
    }
    notify(last)
    this.watchers.add(wake)
    return () => this.watchers.delete(wake)
  }
  cursor() { return this.one('SELECT coalesce(max(seq),0) n FROM journal').n }
  events(thread, after, limit = 300) {
    return this.rows('SELECT * FROM journal WHERE thread=? AND seq>? ORDER BY seq LIMIT ?', thread, after, limit)
      .map(e => ({ ...e, data: JSON.parse(e.data) }))
  }
  add(b, actor, kind, input, meta = {}, output = '') {
    const id = this.exec('INSERT INTO original(thread,batch,actor,kind,created,input,output,meta) VALUES(?,?,?,?,?,?,?,?)',
      b.thread, b.id, actor, kind, Date.now(), input, output, encode(meta)).lastInsertRowid
    this.event(b.thread, b.id, kind, { id, actor })
    return id
  }
  change(id, output, meta) {
    this.exec('UPDATE original SET output=?,meta=? WHERE id=?', output, encode(meta), id)
  }
  entry(id) {
    const row = this.one('SELECT * FROM original WHERE id=?', id)
    check(row, '找不到原文')
    return { ...row, meta: JSON.parse(row.meta) }
  }
  entries(batch, actor) {
    const rows = actor ? this.rows('SELECT * FROM original WHERE batch=? AND actor=? ORDER BY id', batch, actor)
      : this.rows('SELECT * FROM original WHERE batch=? ORDER BY id', batch)
    return rows.map(m => ({ ...m, meta: JSON.parse(m.meta) }))
  }
  historyPage(thread,batch,id,{offset=0,length=16000}) {
    check(Number.isSafeInteger(id) && id>0 && Number.isSafeInteger(offset) && offset>=0 &&
      Number.isSafeInteger(length) && length>0 && length<=32000,'原文编号或分页范围无效')
    // SQLite substr/length on TEXT count Unicode scalars like the Codex
    // composer. Never load the rest of a large original into the next turn.
    const row=this.one(`SELECT actor,kind,substr(material,?,?) AS text,length(material) AS total FROM (
        SELECT actor,kind,coalesce(nullif(output,''),input) AS material FROM original
        WHERE id=? AND thread=? AND batch<>?
      )`,offset+1,length,id,thread,batch)
    check(row, '禁止读取其他项目或本轮未核实的记录')
    check(offset<row.total,'原文偏移超出范围')
    return {id,role:row.actor,text:row.text,offset,total:row.total,
      ...(offset+length<row.total ? {next:offset+length}:{}),
      ...(row.kind==='progress'?{kind:'progress',note:'过程记录，不能作为最终结论'}:{})}
  }
  // Search literal Chinese substrings. Never cross the selected thread boundary.
  search(thread, query, limit = 24, beforeBatch = null) {
    check(typeof query === 'string' && query.trim() && query.length <= 256, '请输入检索内容')
    this.thread(thread)
    return this.rows(`SELECT id,thread,batch,actor,kind,created,input,output FROM original
      WHERE thread=? AND (? IS NULL OR (batch<>? AND kind<>'progress'))
        AND (instr(lower(input),lower(?)) OR instr(lower(output),lower(?)))
      ORDER BY id DESC LIMIT ?`, thread, beforeBatch,beforeBatch,query, query, limit).map(row => {
      const text = [row.output, row.input].find(s => s.toLowerCase().includes(query.toLowerCase())) ?? ''
      const start = Math.max(0, text.toLowerCase().indexOf(query.toLowerCase()) - 70)
      const { id, thread, batch, actor, kind, created } = row
      return { id, thread, batch, actor, kind, created, snippet: text.slice(start, start + 230) }
    })
  }
  publication(batch) { return unpack(this.one('SELECT doc FROM publications WHERE batch=?', batch)) }
  publishState(intent) {
    this.exec(`INSERT INTO publications VALUES(?,?,?,?) ON CONFLICT(batch)
      DO UPDATE SET state=excluded.state,doc=excluded.doc`, intent.batch, intent.revision, intent.state, encode(intent))
  }
}
