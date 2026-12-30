import { readFileSync, lstatSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { ROOT, HISTORY, check, file, sha } from './common.js'
import { Store } from './runtime/store.js'

// Read-only viewer. Closing or restarting it cannot cancel a role or decide T05.
export function hasNight() {
  try {
    const path=join(HISTORY,'runtime.sqlite'),stat=lstatSync(path)
    return stat.isFile() && stat.nlink===1 && stat.uid===process.getuid() && realpathSync(path)===path
  } catch { return false }
}
let store
const files = new Map([['/night', ['index.html','text/html']], ['/app.js',['app.js','text/javascript']], ['/style.css',['style.css','text/css']]])
export function night(pathname,searchParams,send,res) {
    if (files.has(pathname)) {
      const [path, type] = files.get(pathname)
      return send(readFileSync(join(ROOT, 'web', path)), type)
    }
    check(hasNight(),'这台机器没有夜航验收存档')
    store ??= new Store(undefined, true)
    if (pathname === '/runs') return send(JSON.stringify(store.list()))
    const [, id, type] = pathname.match(/^\/runs\/([0-9a-f-]{36})\/(events|1|2|page)$/) ?? []
    check(id, '未知批次')
    const run = store.open(id)
    if (type === 'events') {
      const after = Number(searchParams.get('after') || 0)
      check(Number.isSafeInteger(after) && after >= 0, '错误序号')
      return send(JSON.stringify(run.events(after)))
    }
    const expected = type === 'page' ? run.last('verified') :
      run.events().find(e => e.kind === 'snapshot' && e.version === Number(type))
    check(expected, '未生成')
    const content = file(join(type === 'page' ? run.sample : run.version(type), 'index.html'))
    check(sha(content) === expected.revision, '文件已变')
    res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'")
    return send(content, 'text/html')
}
