import { createServer } from 'node:http'
import { chmodSync, lstatSync, unlinkSync } from 'node:fs'
import { check } from './common.js'
import { Runtime } from './desk/runtime.js'
import {prepareDesk} from './desk/layout.js'
import { layout, practiceRoot, deskRoot, readBody, reply, socketPath, socketRequest, streamCursors } from './desk/transport.js'
import { handle } from './desk/views.js'

process.umask(0o077)
prepareDesk(layout)
check(Buffer.byteLength(socketPath) < 103, 'Runtime 套接字路径过长')
if (lstatSync(socketPath,{throwIfNoEntry:false})) {
  try {
    await socketRequest({op:'ping'})
    console.log('Runtime 已运行')
    process.exit(0)
  } catch (e) {
    if (e.code !== 'ECONNREFUSED' || !lstatSync(socketPath).isSocket()) throw e
    unlinkSync(socketPath)
  }
}
let rt
const streams = new Set()
const server = createServer(async (req,res) => {
  try {
    if (req.method === 'GET' && req.url === '/events') {
      streams.add(res)
      res.once('close',() => streams.delete(res))
      return streamCursors(res,notify => rt.store.subscribe(notify))
    }
    check(req.method === 'POST' && req.url === '/rpc','未知接口')
    const data = await readBody(req)
    reply(res,await handle(rt,data))
  } catch (error) { reply(res,null,error) }
})
server.listen(socketPath,() => {
  chmodSync(socketPath,0o600)
  rt = new Runtime({root:deskRoot,practice:practiceRoot,archive:true,subscriptions:!layout.temporary})
  console.log('UniAI Runtime ·', process.pid, socketPath)
})
async function shutdown() {
  server.close()
  for (const stream of streams) stream.destroy()
  await rt?.close()
}
process.once('SIGTERM',shutdown)
process.once('SIGINT',shutdown)
