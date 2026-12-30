import {deskWeb} from './desk/http.js'
import { openSync, closeSync, constants } from 'node:fs'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import { ROOT, check } from './common.js'
import {prepareDesk,deskIdentity} from './desk/layout.js'
import { cursorRelay, deskRoot, layout, socketRequest } from './desk/transport.js'

process.umask(0o077)
const port = Number(process.env.UNIAI_PORT || 4397)
check(Number.isInteger(port) && port > 1024 && port < 65536 && port !== 4280,'端口无效')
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
const web = deskWeb({port,workspace,notifications,ensureRuntime})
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
