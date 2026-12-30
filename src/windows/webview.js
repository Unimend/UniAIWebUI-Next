import {spawn} from 'node:child_process'
import {dirname,join} from 'node:path'
import {mkdtempSync} from 'node:fs'
import {rm} from 'node:fs/promises'
import {check,LOCAL,RUNTIME} from '../common.js'
import {privateDirectory} from '../installation.js'
import {trustedFile} from './process.js'

// Separate process and fresh InPrivate browser profile. The project page
// never gets the workspace's window header, cookies, IPC or local storage.
function launch(url,steps,signal){
  signal?.throwIfAborted()
  const inspect=steps!==undefined
  const exe=trustedFile(join(RUNTIME,'PageView.exe'))
  const parent=join(dirname(LOCAL),'pages')
  privateDirectory(parent,true)
  const cwd=mkdtempSync(join(parent,'view-')),id=privateDirectory(cwd)
  const env={PATH:join(process.env.SystemRoot,'System32'),TEMP:cwd,TMP:cwd}
  for(const key of ['SystemRoot','WINDIR','USERPROFILE','LOCALAPPDATA','APPDATA','ProgramFiles','ProgramFiles(x86)','ProgramData','SystemDrive']){
    if(process.env[key])env[key]=process.env[key]
  }
  const child=spawn(exe,[inspect?'--inspect':'--display'],{cwd,env,windowsHide:inspect,stdio:['pipe','pipe','pipe']})
  const ready=Promise.withResolvers()
  let output='',errBuf='',closed=false,force
  const close=()=>{
    if(closed)return
    closed=true
    child.stdin.end()
    force=setTimeout(()=>{if(child.exitCode===null)child.kill()},3000)
    force.unref()
  }
  const timer=setTimeout(close,inspect?40000:22000)
  const done=new Promise(resolve=>{
    child.once('error',()=>ready.reject(new Error('网页检查程序无法启动')))
    child.stdin.on('error',()=>{})
    child.stderr.setEncoding('utf8')
    child.stderr.on('data',chunk=>{if(errBuf.length<512)errBuf+=chunk.slice(0,512-errBuf.length)})
    child.stdout.setEncoding('utf8')
    child.stdout.on('data',chunk=>{
      output+=chunk
      if(output.length>8192)return close()
      if(!inspect&&output.trim()==='READY'){
        clearTimeout(timer)
        ready.resolve()
      }
    })
    child.once('close',async code=>{
      clearTimeout(timer)
      clearTimeout(force)
      closed=true
      signal?.removeEventListener('abort',close)
      if(inspect&&code===0&&output.length<=8192)ready.resolve(output)
      else{
        const detail=errBuf.replace(/[A-Za-z]:\\[^\s]+/g,'').replace(/[\0-\x1f\x7f]+/g,' ').trim().slice(0,200)
        ready.reject(new Error(detail?`暂时无法显示本机预览（${detail}），请检查 Edge WebView2`:'暂时无法显示本机预览，请检查 Edge WebView2'))
      }
      try{
        if(privateDirectory(cwd)===id)await rm(cwd,{recursive:true,force:true,maxRetries:6,retryDelay:150})
      }catch{}
      resolve()
    })
  })
  signal?.addEventListener('abort',close,{once:true})
  child.stdin.write(JSON.stringify({url,steps:steps??[]})+'\n')
  return {ready:ready.promise,done,close:async()=>{close();await done}}
}

export async function inspectPage(url,steps,signal){
  const page=launch(url,steps,signal)
  try{
    const report=await page.ready
    signal?.throwIfAborted()
    return report
  }finally{await page.close()}
}
export async function showPreview(current){
  check(current?.expiresAt>Date.now() && current.alive?.()!==false,'预览已结束，请重新启动')
  if(!current.window){
    const page=launch(current.url)
    current.window=page
    const previous=current.close
    current.close=async()=>{await Promise.allSettled([page.close(),previous()])}
    page.done.then(()=>{
      if(current.window===page){
        delete current.window
        current.close=previous
      }
    })
  }
  await current.window.ready
  return {ok:true}
}
