import {createServer} from 'node:http'
import {readFileSync} from 'node:fs'
import {join} from 'node:path'
import {ROOT, check} from '../common.js'
import {deskIdentity} from './layout.js'
import {layout, readBody, relay, reply, streamCursors} from './transport.js'
import {night, hasNight} from '../night-viewer.js'
import {hasReplay} from './replay.js'

const assets = ['desk.js','ui.js','desk.css','commands.js','preview.js','markdown.js',
  'live.js','handoff-ui.js','memory-ui.js','client-ui.js','subscriptions.js','outputs.js','archive-ui.js','desk-extra.css',
  'global-search.js','global-search.css','attachments.js','attachments.css','project-ui.js','project-ui.css']
const names = new Map([['/','index.html'],['/proof','index.html'],
  ...assets.flatMap(name => [['/' + name,name],['/desk/' + name,name]])])

// The same origin, cursor stream, payload checks and static asset list apply
// to the browser on macOS and to the private WebView on Windows.
export function deskWeb({port,workspace,notifications,ensureRuntime,send:sendRuntime,authorize}) {
  const server = createServer(async (req,res) => {
    res.setHeader('Cache-Control','no-store')
    res.setHeader('X-Content-Type-Options','nosniff')
    res.setHeader('Referrer-Policy','no-referrer')
    res.setHeader('Cross-Origin-Resource-Policy','same-origin')
    res.setHeader('Content-Security-Policy',"default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-src 'self' blob:; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'")
    try {
      const host = req.headers.host
      const addr = server.address()
      const boundPort = addr && typeof addr === 'object' ? addr.port : port
      check(['127.0.0.1:' + boundPort,'localhost:' + boundPort].includes(host),'仅限本机')
      if (authorize && !authorize(req)) {
        req.resume()
        return reply(res,null,new Error('仅允许本机工作台窗口访问'),403)
      }
      const { pathname, searchParams } = new URL(req.url,'http://' + host)
      if (req.method === 'POST' && (pathname === '/api' || pathname === '/events')) {
        check(req.headers.origin === 'http://' + host && req.headers['x-uniai-desk'] === '2' &&
          req.headers['content-type'] === 'application/json','禁止跨站请求')
        if (req.headers['x-uniai-workspace']!==workspace || deskIdentity(layout)!==workspace) {
          req.resume()
          return reply(res,null,new Error('本页与当前工作台不匹配。请保留草稿并重新打开对应的工作台。'),409)
        }
        const data = await readBody(req)
        if (pathname === '/api') return relay(res,data,ensureRuntime,sendRuntime)
        check(req.url === '/events' && req.headers.accept === 'text/event-stream' &&
          data && typeof data === 'object' && !Array.isArray(data) && !Object.keys(data).length,'订阅请求无效')
        return streamCursors(res,notifications)
      }
      check(req.method === 'GET', '不支持该请求')
      const send = (body,type = 'application/json') => {
        res.setHeader('Content-Type',type + '; charset=utf-8')
        res.end(body)
      }
      if (pathname==='/proof') check(!authorize && !layout.temporary && hasReplay(),'当前环境没有此验收存档')
      if (names.has(pathname)) {
        const type = names.get(pathname)==='index.html' ? 'text/html' : pathname.endsWith('.css') ? 'text/css':'text/javascript'
        const asset=readFileSync(join(ROOT,'web/desk',names.get(pathname)))
        return send(type==='text/html'?asset.toString('utf8').replace('__UNIAI_WORKSPACE__',workspace):asset,type)
      }
      check(!authorize && !layout.temporary && hasNight(),'当前环境没有此验收存档')
      return night(pathname,searchParams,send,res)
    } catch (e) { reply(res,null,e,req.method === 'GET' ? 404:400) }
  })
  return server
}
