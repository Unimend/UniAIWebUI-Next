import {createHash, randomUUID} from 'node:crypto'
import {createReadStream, createWriteStream, existsSync, lstatSync, realpathSync, renameSync, unlinkSync} from 'node:fs'
import {mkdir} from 'node:fs/promises'
import {join} from 'node:path'
import {pipeline} from 'node:stream/promises'
import clients from './clients.json' with { type:'json' }

export const specs=Object.freeze(Object.fromEntries(Object.entries(clients).map(([k,v])=>[k,Object.freeze(v)])))
const checked=new Map(),jobs=new Map()
const present=(p)=>!!lstatSync(p,{throwIfNoEntry:false})
export function component(folder,client) {
  if (!Object.hasOwn(specs,client)) throw Error('不支持的客户端')
  const {version,file}=specs[client]
  return join(folder,version+'-'+file)
}
function signature(path) {
  const st=lstatSync(path,{bigint:true})
  if(!st.isFile() || st.nlink!==1n || realpathSync.native(path)!==path || st.size>650000000n) throw Error('客户端文件类型不符')
  return [st.dev,st.ino,st.size,st.ctimeNs,st.mtimeNs].join('/')
}
async function verify(path,spec) {
  const id=signature(path)
  const h=createHash(spec.sha256?'sha256':'sha512')
  for await(const chunk of createReadStream(path))h.update(chunk)
  if (h.digest('hex')!==(spec.sha256??spec.sha512)||id!==signature(path))throw Error('客户端文件校验失败')
  return id
}
export function verifiedComponent(folder,client) {
  const path=component(folder,client)
  if (!checked.has(path) || checked.get(path)!==signature(path))throw Error('客户端需要重新校验')
  return path
}

// A download needs an explicit request. An existing file is never silently
// replaced. Restore and startup can only verify files from the locked manifest.
export async function ensureComponent(folder,client,{download=false,signal}={}) {
  const path=component(folder,client),spec=specs[client]
  if (jobs.has(path))return jobs.get(path)
  const job=(async()=>{
    signal?.throwIfAborted()
    await mkdir(folder,{recursive:true})
    if(!lstatSync(folder).isDirectory() || realpathSync.native(folder)!==folder)throw Error('客户端目录不符')
    if(!present(path)){
      if(!download)throw Error('尚未安装工作台专用客户端')
      const tmp=join(folder,randomUUID()+'.part')
      try{
        const timeout=AbortSignal.timeout(600000)
        const abort=signal?AbortSignal.any([signal,timeout]):timeout
        const response=await fetch(spec.url,{signal:abort,headers:{'User-Agent':'UniAIWebUI-Next'}})
        if(!response.ok || !response.body || new URL(response.url).protocol!=='https:')throw Error('客户端下载失败 · HTTP '+response.status)
        let bytes=0
        await pipeline(response.body,async function*(stream){
          for await(const chunk of stream){
            bytes+=chunk.byteLength
            if(bytes>650000000)throw Error('客户端文件过大')
            yield chunk
          }
        },createWriteStream(tmp,{flags:'wx'}),{signal:abort})
        await verify(tmp,spec)
        abort.throwIfAborted()
        if(present(path))throw Error('下载期间客户端文件发生变化')
        renameSync(tmp,path)
      }finally{if(existsSync(tmp))unlinkSync(tmp)}
    }
    checked.set(path,await verify(path,spec))
    return verifiedComponent(folder,client)
  })()
  jobs.set(path,job)
  try{return await job}finally{jobs.delete(path)}
}
