import {createServer,request} from 'node:http'
import {randomBytes} from 'node:crypto'
import {join,extname,basename,dirname} from 'node:path'
import {lstatSync,readdirSync} from 'node:fs'
import {setImmediate} from 'node:timers/promises'
import {check,directory} from '../common.js'
import {info,relativeName} from './files.js'
import {checkedBytes,eligible,privateText} from './project-snapshot.js'

const lifetime=600000
const active=new Set()
const contentTypes=new Map(Object.entries({
  '.html':'text/html','.htm':'text/html','.css':'text/css','.js':'text/javascript','.mjs':'text/javascript',
  '.json':'application/json','.txt':'text/plain','.svg':'image/svg+xml','.png':'image/png','.jpg':'image/jpeg',
  '.jpeg':'image/jpeg','.webp':'image/webp','.avif':'image/avif','.gif':'image/gif','.ico':'image/x-icon',
  '.woff':'font/woff','.woff2':'font/woff2','.otf':'font/otf','.ttf':'font/ttf'
}))
const csp=[
  "default-src 'none'", "sandbox allow-scripts allow-same-origin", "frame-ancestors 'none'", "form-action 'none'",
  "worker-src 'none'", "frame-src 'none'", "base-uri 'none'", "object-src 'none'",
  "script-src 'self' 'unsafe-inline'", "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:", "font-src 'self' data:", "connect-src 'self'"
].join('; ')
const headers={
  'Cache-Control':'no-store','X-Content-Type-Options':'nosniff','X-Frame-Options':'DENY',
  'Content-Security-Policy':csp,'Referrer-Policy':'same-origin',
  'Cross-Origin-Opener-Policy':'same-origin','Cross-Origin-Resource-Policy':'same-origin',
  'Permissions-Policy':'camera=(), microphone=(), geolocation=(), payment=(), usb=(), clipboard-read=(), clipboard-write=()'
}

// The HTTP server serves an immutable, bounded map. It has no live filesystem
// route and cannot forward browser requests to the Runtime or a dev shell.
async function assets(work,built,signal) {
  directory(work)
  const roots=built?['dist','build','']:['']
  let selected=roots.find(dir=>{
    const site=join(work,dir)
    return info(site)?.isDirectory()&&info(join(site,'index.html'))?.isFile()
  })
  if(selected===undefined){
    const subdirs=readdirSync(work,{withFileTypes:true})
      .filter(entry=>entry.isDirectory()&&eligible(entry.name))
      .map(entry=>({name:entry.name,stat:info(join(work,entry.name,'index.html'))}))
      .filter(item=>item.stat?.isFile())
      .sort((a,b)=>b.stat.mtimeMs-a.stat.mtimeMs||a.name.localeCompare(b.name))
    if(subdirs.length)selected=subdirs[0].name
  }
  check(selected!==undefined,'未找到可预览的 index.html（支持工程根目录、dist、build 或一级子目录）')
  const root=join(work,selected)
  const files=new Map()
  let total=0,count=0
  async function read(dir,prefix) {
    signal?.throwIfAborted()
    directory(dir)
    for(const entry of readdirSync(dir,{withFileTypes:true})){
      if(++count%32===0)await setImmediate(undefined,{signal})
      const name=prefix+entry.name
      check(count<12000&&name.length<768,'预览文件过多或路径过长')
      if(!eligible(name)||/^(?:package(?:-lock)?|tsconfig|jsconfig)\.json$/i.test(entry.name))continue
      const path=join(dir,entry.name)
      if(entry.isDirectory()){await read(path,name+'/');continue}
      const type=contentTypes.get(extname(name).toLowerCase())
      if(!entry.isFile()||!type)continue
      const st=lstatSync(path)
      const bytes=checkedBytes(path,st)
      total+=bytes.length
      check(total<=32*1024*1024,'预览内容超过 32 MiB')
      const text=type.startsWith('text/')||type==='image/svg+xml'||type==='application/json'
      if(text&&privateText(bytes))continue
      files.set('/'+name,{bytes,type:text?type+'; charset=utf-8':type})
    }
  }
  await read(root,'')
  check(files.get('/index.html')?.bytes.length,'入口为空或含私密信息，未提供预览')
  return {files,entry:selected?selected+'/index.html':'index.html'}
}

function verify(url,signal) {
  return new Promise((resolve,reject)=>{
    const req=request(url,{method:'GET',agent:false,timeout:3500,signal},res=>{
      let size=0
      res.on('data',buf=>{size+=buf.length})
      res.once('error',reject)
      res.once('end',()=>resolve(res.statusCode===200&&size>0))
    })
    req.once('timeout',()=>req.destroy(new Error('本机预览无响应')))
    req.once('error',reject)
    req.end()
  })
}

export async function previewProject(work,{built=false,keepPreview=false,signal}={}) {
  check(active.size<4,'同时打开预览过多，请先关闭一个预览')
  const {files,entry}=await assets(work,built,signal)
  return serveLocal({files,entry,keepPreview,signal})
}

export async function previewFile(work,relPath,{keepPreview=false,signal}={}) {
  relativeName(relPath)
  check(/\.html?$/i.test(relPath),'仅支持预览 HTML 网页文件')
  check(active.size<4,'同时打开预览过多，请先关闭一个预览')
  directory(work)
  const dir=dirname(relPath)
  const folder=dir==='.'?'':dir
  const entryFile=basename(relPath)
  const site=folder?join(work,folder):work
  check(info(site)?.isDirectory()&&info(join(work,relPath))?.isFile(),'未找到要预览的 HTML 文件')
  const files=new Map()
  let total=0,count=0
  async function read(currentDir,prefix) {
    signal?.throwIfAborted()
    directory(currentDir)
    for(const entry of readdirSync(currentDir,{withFileTypes:true})){
      if(++count%32===0)await setImmediate(undefined,{signal})
      const name=prefix+entry.name
      check(count<12000&&name.length<768,'预览文件过多或路径过长')
      if(!eligible(name)||/^(?:package(?:-lock)?|tsconfig|jsconfig)\.json$/i.test(entry.name))continue
      const path=join(currentDir,entry.name)
      if(entry.isDirectory()){await read(path,name+'/');continue}
      const type=contentTypes.get(extname(name).toLowerCase())
      if(!entry.isFile()||!type)continue
      const st=lstatSync(path)
      const bytes=checkedBytes(path,st)
      total+=bytes.length
      check(total<=32*1024*1024,'预览内容超过 32 MiB')
      const text=type.startsWith('text/')||type==='image/svg+xml'||type==='application/json'
      if(text&&privateText(bytes))continue
      files.set('/'+name,{bytes,type:text?type+'; charset=utf-8':type})
    }
  }
  await read(site,'')
  check(files.get('/'+entryFile)?.bytes.length,'入口为空或含私密信息，未提供预览')
  return serveLocal({files,entry:relPath,entryPath:'/'+entryFile,keepPreview,signal})
}

export async function serveLocal({files,entry,entryPath='/index.html',keepPreview,signal,read,shutdown}){
  const token=randomBytes(16).toString('hex')
  let host,origin,timer,closing
  const server=createServer({requestTimeout:5000,headersTimeout:4000,keepAliveTimeout:1000},async(req,res)=>{
    const deny=()=>{res.writeHead(404,headers);res.end()}
    try{
      if(req.headers.host!==host||!['GET','HEAD'].includes(req.method)||
        !/^\/(?!\/)/.test(req.url)||req.headers['service-worker'])return deny()
      const url=new URL(req.url,origin)
      if(url.origin!==origin || (req.headers.origin&&req.headers.origin!==origin))return deny()
      const path=decodeURIComponent(url.pathname)
      const entryRequest=(path==='/'||path===entryPath||path==='/index.html')&&url.searchParams.get('preview')===token
      if(!entryRequest&&!(req.headers.referer&&new URL(req.headers.referer).origin===origin))return deny()
      if(entryRequest)url.searchParams.delete('preview')
      const asset=read?await read(url):files.get(path==='/'?entryPath:path.endsWith('/')?path+'index.html':path)
      if(!asset)return deny()
      res.writeHead(200,{...headers,'Content-Type':asset.type,'Content-Length':asset.bytes.length})
      res.end(req.method==='HEAD'?undefined:asset.bytes)
    }catch{deny()}
  })
  server.maxConnections=32
  server.unref()
  const close=()=>{
    if(closing)return closing
    clearTimeout(timer)
    active.delete(close)
    signal?.removeEventListener('abort',onCancel)
    closing=new Promise(resolve=>{
      server.close(()=>{files?.clear();resolve()})
      server.closeAllConnections()
    }).finally(()=>shutdown?.())
    return closing
  }
  const onCancel=()=>{void close()}
  try{
    signal?.throwIfAborted()
    check(active.size<4,'同时打开预览过多，请先关闭一个预览')
    active.add(close)
    await new Promise((resolve,reject)=>{
      server.once('error',reject)
      server.listen({port:0,host:'127.0.0.1',exclusive:true},resolve)
    })
    host='127.0.0.1:'+server.address().port
    origin='http://'+host
    const url=origin+'/?preview='+token
    signal?.addEventListener('abort',onCancel,{once:true})
    signal?.throwIfAborted()
    check(await verify(url,signal),'本机预览入口没有返回内容')
    signal?.throwIfAborted()
    const output=entry+' · 本机 HTTP 检查成功'+(files?' · '+files.size+' 个静态文件':'')
    if(!keepPreview){await close();return {output}}
    timer=setTimeout(close,lifetime)
    timer.unref()
    return {output,preview:{url,close,expiresAt:Date.now()+lifetime}}
  }catch(error){await close();throw error}
}
export async function closePreviews(){await Promise.all([...active].map(close=>close()))}
