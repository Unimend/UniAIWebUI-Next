// Copied to the sandboxed project snapshot. Vite and all project plugins
// load here. The Runtime never imports project modules.
import {createServer as http} from 'node:http'
import {createServer as vite} from 'vite'
import {join} from 'node:path'
const root=process.cwd()
const scoped=await vite({
  root,base:'/',mode:'development',logLevel:'error',clearScreen:false,
  envDir:false,cacheDir:join(root,'node_modules/.vite'),
  server:{middlewareMode:true,hmr:false,watch:null,open:false,cors:false,
    host:'127.0.0.1',allowedHosts:['localhost'],fs:{strict:true,allow:[root]}}
})
const server=http(scoped.middlewares)
server.listen(join(process.env.TMPDIR,'dev.sock'),()=>process.stdout.write('UNIAI_READY\n'))
process.stdin.resume()
process.stdin.once('end',()=>process.exit())
