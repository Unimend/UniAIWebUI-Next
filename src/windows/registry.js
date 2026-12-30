import {createHash} from 'node:crypto'
import {join} from 'node:path'
import {mkdirSync,readFileSync,writeFileSync} from 'node:fs'
import {check} from '../common.js'

// npm runs offline even with one-time authorization. Only this small broker
// can download the exact registry tarballs from the validated lock. Populate
// npm's content-addressed cache, without changing package.json or the lock.
export function registryEntries(packages){
  const items=new Map()
  const enabled=(spec,name)=>!Array.isArray(spec)||
    (!spec.includes('!'+name)&&(spec.every(s=>typeof s==='string'&&s.startsWith('!'))||spec.includes(name)||spec.includes('any')))
  for(const [path,entry] of Object.entries(packages)){
    if(!path)continue
    const {resolved,integrity}=entry
    check(typeof resolved==='string'&&resolved.length<400&&
      /^https:\/\/registry\.npmjs\.org\/(?:@[\w.-]+\/)?[\w.-]+\/-\/[\w.+-]+\.tgz$/.test(resolved)&&
      new URL(resolved).href===resolved&&/^sha512-[A-Za-z0-9+/]{86}==$/.test(integrity),'依赖清单里有未经验证的来源')
    if(entry.optional && (!enabled(entry.os,'win32')||!enabled(entry.cpu,'x64')))continue
    items.set(integrity,resolved)
    check(items.size<=600,'一次隔离安装限 600 个依赖包')
  }
  return [...items]
}
export async function stageRegistry(base,signal){
  const {packages}=JSON.parse(readFileSync(join(base,'work','package-lock.json'),'utf8'))
  const todo=registryEntries(packages)
  const controller=new AbortController()
  const cancel=AbortSignal.any([controller.signal,AbortSignal.timeout(145000),...(signal?[signal]:[])])
  let total=0
  async function stage(){
    while(todo.length){
      cancel.throwIfAborted()
      const [sri,url]=todo.pop()
      const res=await fetch(url,{redirect:'error',credentials:'omit',referrerPolicy:'no-referrer',
        signal:AbortSignal.any([cancel,AbortSignal.timeout(35000)])})
      check(res.status===200&&res.body,'无法下载锁定的 npm 依赖（HTTP '+res.status+'）')
      let size=0
      const pieces=[],hash=createHash('sha512')
      for await(const chunk of res.body){
        size+=chunk.length
        total+=chunk.length
        check(size<=32*1024*1024&&total<=192*1024*1024,'依赖包下载超过隔离安装上限')
        pieces.push(chunk)
        hash.update(chunk)
      }
      const digest=hash.digest()
      check('sha512-'+digest.toString('base64')===sri,'锁定依赖的 SHA-512 校验失败')
      const key=digest.toString('hex')
      const dir=join(base,'home','cache','_cacache','content-v2','sha512',key.slice(0,2),key.slice(2,4))
      mkdirSync(dir,{recursive:true})
      writeFileSync(join(dir,key.slice(4)),Buffer.concat(pieces),{flag:'wx'})
    }
  }
  const calls=Array.from({length:Math.min(5,todo.length)},stage)
  try{await Promise.all(calls)}
  finally{controller.abort();await Promise.allSettled(calls)}
}
