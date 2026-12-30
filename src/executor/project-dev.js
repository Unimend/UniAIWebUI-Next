import {request} from 'node:http'
import {join} from 'node:path'
import {copyFileSync,constants,lstatSync} from 'node:fs'
import {ROOT,check,file} from '../common.js'
import {diagnostic,sandboxDev} from './project-sandbox.js'
import {serveLocal} from './project-preview.js'

const contentType=/^((?:text\/(?:html|plain|css|javascript)|application\/(?:javascript|json)|image\/(?:png|svg\+xml|jpeg|gif|ico|x-icon|webp|avif)|font\/(?:woff2?|ttf|otf)))(?:;\s*charset=utf-8)?$/i

// On macOS Vite listens only on a private Unix socket. Forward a local GET, never
// cookies, user headers, absolute upstream URLs or Vite upgrade requests.
function asset(socketPath,url,signal) {
  const path=decodeURIComponent(url.pathname)
  if(path.length>800 || url.search.length>1024 || /[\0-\x1f\\%]|\/(?:\.{1,2}\/|@fs\/|__open-in-editor)|(?:^|\/)(?:package(?:-lock)?\.json|\.uniai-dev\.mjs|\.env(?:\.|\/|$))/.test(path))return
  if(path==='/@vite/client'){
    const shim='const noop=()=>{};export const createHotContext=()=>({accept:noop,acceptExports:noop,dispose:noop,prune:noop,decline:noop,invalidate:noop,on:noop,off:noop,send:noop,data:{}});export const injectQuery=(url)=>url;export function updateStyle(id,s){let x=document.getElementById(id);if(!x){x=document.createElement("style");x.id=id;document.head.append(x)}x.textContent=s}export function removeStyle(id){document.getElementById(id)?.remove()}'
    return {type:'text/javascript; charset=utf-8',bytes:Buffer.from(shim)}
  }
  if(typeof socketPath==='function')return socketPath(url.pathname+url.search,contentType)
  return new Promise((resolve,reject)=>{
    const req=request({socketPath,path:url.pathname+url.search,method:'GET',agent:false,timeout:9000,signal,
      headers:{host:'localhost',accept:path==='/'?'text/html':'*/*'}},res=>{
      const type=res.headers['content-type']??''
      if(res.statusCode!==200||!contentType.test(type)){
        res.destroy();resolve();return
      }
      let size=0
      const parts=[]
      res.on('data',buf=>{
        size+=buf.length
        if(size>8*1024*1024)res.destroy(new Error('开发服务返回的资源过大'))
        else parts.push(buf)
      })
      res.once('end',()=>resolve({type,bytes:Buffer.concat(parts)}))
      res.once('error',reject)
    })
    req.once('error',reject)
    req.once('timeout',()=>req.destroy(new Error('开发服务等待超时')))
    req.end()
  })
}

export async function viteDev(ctx,{keepPreview,signal}) {
  const script=join(ROOT,'src/executor/vite-runner.mjs')
  file(script)
  copyFileSync(script,join(ctx.work,'.uniai-dev.mjs'),constants.COPYFILE_EXCL)
  if(process.platform==='win32')return (await import('../windows/dev.js')).windowsDev(ctx,{keepPreview,signal,asset})
  const socket=join(ctx.base,'tmp','dev.sock')
  check(Buffer.byteLength(socket)<103,'临时目录过长，无法启动开发服务')
  const child=sandboxDev(ctx.base)
  const started=Promise.withResolvers()
  let error='',out='',volume=0,timer,closing,expired=false,release
  const kill=()=>{
    if(!child.pid || expired)return
    try{process.kill(-child.pid,'SIGKILL')}catch(e){if(e.code!=='ESRCH')child.kill('SIGKILL')}
  }
  const onAbort=()=>{started.reject(new Error('已取消'));kill()}
  const done=new Promise(resolve=>{
    child.once('error',e=>{expired=true;resolve();started.reject(e)})
    child.once('exit',()=>{
      kill()
      expired=true
      started.reject(new Error('Vite 未能启动。'+diagnostic(error,[ctx.base]).slice(-800)))
      release?.()
    })
    child.once('close',resolve)
  })
  const close=()=>{
    if(!closing){
      signal?.removeEventListener('abort',onAbort)
      kill()
      closing=done.then(()=>ctx.drop())
    }
    return closing
  }
  const capture=chunk=>{volume+=chunk.length;if(volume>4*1024*1024)kill()}
  child.stderr.on('data',buf=>{capture(buf);error=(error+buf.toString()).slice(-3000)})
  child.stdout.on('data',buf=>{
    capture(buf)
    out=(out+buf.toString()).slice(-600)
    if(out.includes('UNIAI_READY\n'))started.resolve()
  })
  signal?.addEventListener('abort',onAbort,{once:true})
  timer=setTimeout(()=>started.reject(new Error('Vite 未在限定时间内启动')),35000)
  try{
    if(signal?.aborted)onAbort()
    await started.promise
    clearTimeout(timer)
    const s=lstatSync(socket)
    check(!expired && s.isSocket() && s.uid===process.getuid(),'本地开发服务未就绪')
    const result=await serveLocal({entry:'Vite 开发服务',keepPreview,signal,read:url=>asset(socket,url,signal),shutdown:close})
    if(result.preview){
      release=result.preview.close
      result.preview.dev=true
      result.preview.alive=()=>!expired
      if(expired){await release();throw new Error('开发服务已结束')}
    }
    return result
  }catch(e){await close();throw e}
  finally{clearTimeout(timer)}
}
