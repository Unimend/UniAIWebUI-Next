import {join} from 'node:path'
import {check} from '../common.js'
import {diagnostic} from '../executor/project-sandbox.js'
import {serveLocal} from '../executor/project-preview.js'
import {prepareTools,selectBackend,start,stop} from './process.js'

export async function windowsDev(ctx,{keepPreview,signal,asset}){
  prepareTools(ctx.base,{npm:false})
  const spec=await selectBackend(ctx.base,'node',[join(ctx.work,'.uniai-dev.mjs')],{},signal)
  signal?.throwIfAborted()
  const child=start(spec)
  const ready=Promise.withResolvers(),pending=new Map()
  let closing,ended=false,error='',out='',seq=0,count=0,release
  const quit=()=>{
    if(ended)return
    ended=true
    stop(spec,child)
    ready.reject(new Error('Vite 未启动。'+diagnostic(error,[ctx.base]).slice(-800)))
    for(const waiter of pending.values())waiter.resolve()
    pending.clear()
    if(release)void release().catch(()=>{})
  }
  const done=new Promise(resolve=>{
    child.once('error',quit)
    child.once('close',()=>{quit();resolve()})
  })
  const close=()=>{
    if(!closing){
      signal?.removeEventListener('abort',quit)
      closing=done.then(()=>ctx.drop())
      quit()
    }
    return closing
  }
  async function read(path,contentType){
    if(ended||pending.size>=32)return
    const id=++seq,waiter=Promise.withResolvers()
    const timer=setTimeout(()=>waiter.resolve(),9000)
    pending.set(id,waiter)
    try{
      child.stdin.write(JSON.stringify({id,path})+'\n')
      const result=await waiter.promise
      if(result?.status!==200||typeof result.type!=='string'||result.type.length>100||
        !contentType.test(result.type)||typeof result.data!=='string'||result.data.length>11184812)return
      const bytes=Buffer.from(result.data,'base64')
      if(bytes.length<=8*1024*1024)return {type:result.type,bytes}
    }finally{clearTimeout(timer);pending.delete(id)}
  }
  child.stderr.on('data',chunk=>{
    count+=chunk.length
    error=(error+chunk).slice(-3200)
    if(count>4*1024*1024)quit()
  })
  child.stdout.on('data',chunk=>{
    if(ended)return
    out+=chunk.toString('utf8')
    if(out.length>12*1024*1024)return quit()
    for(let end;(end=out.indexOf('\n'))!==-1;){
      const line=out.slice(0,end)
      out=out.slice(end+1)
      if(!line.startsWith('UNIAI_FRAME ')){
        count+=line.length+1
        if(count>4*1024*1024)return quit()
        continue
      }
      try{
        const msg=JSON.parse(line.slice(12))
        if(msg.ready===true)ready.resolve()
        else pending.get(msg.id)?.resolve(msg)
      }catch{quit();return}
    }
  })
  signal?.addEventListener('abort',quit,{once:true})
  const timer=setTimeout(()=>ready.reject(new Error('Vite 未在限定时间内启动')),35000)
  try{
    if(signal?.aborted)quit()
    await ready.promise
    clearTimeout(timer)
    check(!ended,'Vite 已停止')
    const page=await serveLocal({entry:'Vite 开发服务 · '+spec.label,keepPreview,signal,read:url=>asset(read,url,signal),shutdown:close})
    if(page.preview){
      release=page.preview.close
      page.preview.dev=true
      page.preview.alive=()=>!ended
      if(ended){await release();throw new Error('开发服务已结束')}
    }
    return page
  }catch(e){await close();throw e}
  finally{clearTimeout(timer)}
}
