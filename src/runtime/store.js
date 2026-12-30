import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { check, directory, HISTORY } from '../common.js'

export class Store {
  constructor(base = HISTORY, readOnly = false) {
    this.base = base
    if (!readOnly) mkdirSync(base, { recursive: true, mode: 0o700 })
    directory(base)
    this.db = new DatabaseSync(join(base, 'runtime.sqlite'), { readOnly })
    this.db.exec('PRAGMA busy_timeout = 2500')
    if (!readOnly) this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY, mode TEXT, root_id TEXT UNIQUE, epoch INTEGER,
        manager TEXT, started INTEGER
      );
      CREATE TABLE IF NOT EXISTS events (
        seq INTEGER PRIMARY KEY, run TEXT REFERENCES runs(id), time INTEGER, kind TEXT, data TEXT
      );
      CREATE INDEX IF NOT EXISTS history ON events(run,seq);
      CREATE TABLE IF NOT EXISTS intents (
        resource TEXT PRIMARY KEY, request TEXT UNIQUE, run TEXT REFERENCES runs(id),
        revision TEXT, stage_id TEXT, status TEXT
      );
    `)
  }

  // A single local SQLite writer serializes short critical sections across
  // processes. A committed intent survives a crash between link and receipt.
  locked(work) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = work()
      check(!(result instanceof Promise), '禁止在锁内执行异步操作')
      this.db.exec('COMMIT')
      return result
    } catch (err) {
      this.db.exec('ROLLBACK')
      throw err
    }
  }

  create(mode) {
    const id = randomUUID()
    const path = join(this.base, 'runs', id)
    for (const name of ['sample', 'work', 'versions', 'private']) {
      mkdirSync(join(path, name), { recursive: true, mode: 0o700 })
    }
    const rootId = directory(join(path, 'sample'))
    this.db.prepare('INSERT INTO runs VALUES(?,?,?,1,NULL,?)').run(id, mode, rootId, Date.now())
    const run = this.open(id)
    run.record('started', { mode })
    return run
  }

  list() {
    return this.db.prepare('SELECT id,mode,started FROM runs ORDER BY started DESC, rowid DESC').all()
  }

  open(id) {
    const row = this.db.prepare('SELECT * FROM runs WHERE id=?').get(id)
    check(row, '未找到本地批次')
    const path = join(this.base, 'runs', row.id)
    return {
      ...row, path, store: this,
      sample: join(path, 'sample'), work: join(path, 'work'), priv: join(path, 'private'),
      version: n => join(path, 'versions', String(n)),
      record: (kind, data = {}) => {
        const now = Date.now()
        const { lastInsertRowid } = this.db.prepare('INSERT INTO events(run,time,kind,data) VALUES(?,?,?,?)')
          .run(id, now, kind, JSON.stringify(data))
        return lastInsertRowid
      },
      events: (after = 0) => this.db.prepare('SELECT seq,time,kind,data FROM events WHERE run=? AND seq>? ORDER BY seq')
        .all(id, after).map(e => ({ ...e, ...JSON.parse(e.data), data: undefined })),
      last: kind => {
        const e = this.db.prepare('SELECT data FROM events WHERE run=? AND kind=? ORDER BY seq DESC LIMIT 1').get(id, kind)
        return e && JSON.parse(e.data)
      }
    }
  }

  bind(run, session) {
    const res = this.db.prepare('UPDATE runs SET manager=? WHERE id=? AND manager IS NULL AND epoch=?')
      .run(session, run.id, run.epoch)
    check(res.changes === 1, '本批次已有管家')
    run.manager = session
  }

  close() { this.db.close() }
}
