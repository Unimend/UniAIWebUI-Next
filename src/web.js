import { createServer } from 'node:http'
import { readFileSync, openSync, closeSync, constants } from 'node:fs'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import { ROOT, check } from './common.js'
import {prepareDesk,deskIdentity} from './desk/layout.js'
import { cursorRelay, deskRoot, layout, readBody, relay, reply, socketRequest, streamCursors } from './desk/transport.js'
import { night, hasNight } from './night-viewer.js'
import { hasReplay } from './desk/replay.js'

process.umask(0o077)
const port = Number(process.env.UNIAI_PORT || 4397)
check(Number.isInteger(port) && port > 1024 && port < 65536 && port !== 4280,'端口无效')
const assets = ['desk.js','ui.js','desk.css','commands.js','preview.js','markdown.js',
  'live.js','handoff-ui.js','memory-ui.js','client-ui.js','subscriptions.js','outputs.js','archive-ui.js','desk-extra.css',
  'global-search.js','global-search.css','attachments.js','attachments.css','project-ui.js','project-ui.css']
const names = new Map([['/','index.html'],['/proof','index.html'],
  ...assets.flatMap(name => [['/' + name,name],['/desk/' + name,name]])])
const notifications = cursorRelay()
let launching
async function ensureRuntime() {
  try { return await socketRequest({op:'ping'}) } catch (e) {
    if (!['ENOENT','ECONNREFUSED'].includes(e.code)) throw e
  }
  if (launching) return launching
  launching = (async () => {
    prepareDesk(layout)
    const log = openSync(join(deskRoot,'service.log'),constants.O_WRONLY|constants.O_APPEND|constants.O_CREAT|constants.O_NOFOLLOW,0o600)
    try {
      const child = spawn(process.execPath,[join(ROOT,'src/daemon.js')],{
        cwd:ROOT,detached:true,stdio:['ignore',log,log],
        env:Object.fromEntries(['HOME','PATH','LANG','TMPDIR','UNIAI_DESK_ROOT','UNIAI_PRACTICE_ROOT']
          .filter(k => process.env[k]).map(k => [k,process.env[k]]))
      })
      child.unref()
    } finally { closeSync(log) }
    for (let i=0; i<60; i++) {
      await delay(100)
      try { return await socketRequest({op:'ping'}) } catch {}
    }
    throw new Error('Runtime 启动失败，请检查本机 service.log')
  })()
  try { return await launching } finally { launching = null }
}

prepareDesk(layout)
const workspace=deskIdentity(layout)
const web = createServer(async (req,res) => {
  res.setHeader('Cache-Control','no-store')
  res.setHeader('X-Content-Type-Options','nosniff')
  res.setHeader('Referrer-Policy','no-referrer')
  res.setHeader('Cross-Origin-Resource-Policy','same-origin')
  res.setHeader('Content-Security-Policy',"default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-src 'self' blob:; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'")
  try {
    const host = req.headers.host
    check(['127.0.0.1:' + port,'localhost:' + port].includes(host),'仅限本机')
    const { pathname, searchParams } = new URL(req.url,'http://' + host)
    if (req.method === 'POST' && (pathname === '/api' || pathname === '/events')) {
      check(req.headers.origin === 'http://' + host && req.headers['x-uniai-desk'] === '2' &&
        req.headers['content-type'] === 'application/json','禁止跨站请求')
      if (req.headers['x-uniai-workspace']!==workspace || deskIdentity(layout)!==workspace) {
        req.resume()
        return reply(res,null,new Error('本页与当前工作台不匹配。请保留草稿并重新打开对应的工作台。'),409)
      }
      const data = await readBody(req)
      if (pathname === '/api') return relay(res,data,ensureRuntime)
      check(req.url === '/events' && req.headers.accept === 'text/event-stream' &&
        data && typeof data === 'object' && !Array.isArray(data) && !Object.keys(data).length,'订阅请求无效')
      return streamCursors(res,notifications)
    }
    check(req.method === 'GET', '不支持该请求')
    const send = (body,type = 'application/json') => {
      res.setHeader('Content-Type',type + '; charset=utf-8')
      res.end(body)
    }
    if (pathname==='/proof') check(!layout.temporary && hasReplay(),'当前环境没有此验收存档')
    if (names.has(pathname)) {
      const type = names.get(pathname)==='index.html' ? 'text/html' : pathname.endsWith('.css') ? 'text/css':'text/javascript'
      const asset=readFileSync(join(ROOT,'web/desk',names.get(pathname)))
      return send(type==='text/html'?asset.toString('utf8').replace('__UNIAI_WORKSPACE__',workspace):asset,type)
    }
    check(!layout.temporary && hasNight(),'当前环境没有此验收存档')
    return night(pathname,searchParams,send,res)
  } catch (e) { reply(res,null,e,req.method === 'GET' ? 404:400) }
})
// Claim the requested port before starting a detached Runtime. Launching
// another copy must never create a second service behind an occupied port.
web.once('error',error => {
  console.error(error.code==='EADDRINUSE'?'端口 '+port+' 已占用。未启动新的工作台或 Runtime。':'本机工作台启动失败。')
  process.exitCode=1
})
web.listen(port,'127.0.0.1',async() => {
  try {
    await ensureRuntime()
    console.log('UniAI · http://127.0.0.1:' + port)
  } catch (error) {
    console.error(error.message)
    web.close()
    process.exitCode=1
  }
})
