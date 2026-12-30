// Copied to the sandboxed project snapshot. Vite and all project plugins
// load here. The Runtime never imports project modules.
import {createServer as http} from 'node:http'
import {createServer as vite} from 'vite'
import {join} from 'node:path'
import {createInterface} from 'node:readline'

import {duplexPair} from 'node:stream'
import {request} from 'node:http'

function browserGet(server,path){
  return new Promise((resolve,reject)=>{
    const [client,peer]=duplexPair()
    for(const socket of [client,peer]){
      socket.setTimeout=socket.setNoDelay=socket.setKeepAlive=()=>socket
      socket.destroySoon=()=>socket.end()
      socket.on('error',reject)
    }
    server.emit('connection',peer)
    const req=request({method:'GET',path,createConnection:()=>client,headers:{
      host:'localhost',connection:'close',accept:path==='/'?'text/html':'*/*'
    }},res=>{
      const parts=[]
      let size=0
      res.on('data',chunk=>{
        size+=chunk.length
        if(size>8388608)res.destroy(new Error('Vite response too large'))
        else parts.push(chunk)
      })
      res.once('error',reject)
      res.once('end',()=>resolve({status:res.statusCode,type:res.headers['content-type'],data:Buffer.concat(parts).toString('base64')}))
    })
    req.once('error',reject)
    req.end()
  })
}

const root=process.cwd()
const scoped=await vite({
  root,base:'/',mode:'development',logLevel:'error',clearScreen:false,
  envDir:false,cacheDir:join(root,'node_modules/.vite'),
  server:{middlewareMode:true,hmr:false,watch:null,open:false,cors:false,
    host:'127.0.0.1',allowedHosts:['localhost'],fs:{strict:true,allow:[root]}}
})
const server=http(scoped.middlewares)
if(process.platform==='win32'){
  // Project middleware lives in the isolated child. Its requests travel
  // through inherited streams and an in-memory HTTP connection, not TCP.
  const send=message=>process.stdout.write('\nUNIAI_FRAME '+JSON.stringify(message)+'\n')
  const input=createInterface({input:process.stdin})
  input.on('line',async line=>{
    const {id,path}=JSON.parse(line)
    try{send({id,...await browserGet(server,path)})}
    catch{send({id,status:500})}
  })
  send({ready:true})
}else{
  server.listen(join(process.env.TMPDIR,'dev.sock'),()=>process.stdout.write('UNIAI_READY\n'))
  process.stdin.resume()
}
process.stdin.once('end',()=>process.exit())
