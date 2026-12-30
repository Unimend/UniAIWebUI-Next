// Only started under the project sandbox. This reads a detached copy of
// HEAD, the index and object store. There is no Git command or hook.
import fs from 'node:fs'
import {createRequire} from 'node:module'
import {resolve,sep} from 'node:path'

globalThis.self=globalThis
const require=createRequire(import.meta.url)
const git=require('./git.cjs')
const {diffLines}=require('./diff.cjs')
const root=resolve('.'),repo=resolve('../tools/repository')
const readOnly={}
for(const method of ['readFile','readdir','readlink','stat','lstat','access','realpath']){
  readOnly[method]=async(name,...args)=>{
    const path=resolve(name)
    if(![root,repo].some(p=>path===p||path.startsWith(p+sep)))throw new Error('Git 路径超出副本')
    return fs.promises[method](path,...args)
  }
}
for(const method of ['writeFile','mkdir','rmdir','unlink','symlink']){
  readOnly[method]=async()=>{throw new Error('这里只支持读取 Git 元数据')}
}
const opts={fs:{promises:readOnly},dir:'.',gitdir:'../tools/repository',cache:{}}
const text=b=>b.includes(0)?null:Buffer.from(b).toString('utf8').replaceAll('\r\n','\n')
async function main(){
  const [kind,cached]=process.argv.slice(2)
  const matrix=await git.statusMatrix({...opts,refresh:false})
  const index=new Map()
  await git.walk({...opts,trees:[git.STAGE()],map:async(path,[stage])=>{
    if(stage && await stage.type()==='blob')index.set(path,await stage.oid())
  }})
  const head=matrix.some(row=>row[1])?await git.resolveRef({...opts,ref:'HEAD'}):null
  for(const [file,h,w,s] of matrix){
    if(h===s&&s===w)continue
    if(/[\r\n\0\\]/.test(file)||file.split('/').some(p=>!p||p==='.'||p==='..'))continue
    const tracked=!!(h||s)
    if(!tracked){
      if(kind==='git-status')process.stdout.write('?? '+file+'\0')
      continue
    }
    let before,after
    const staged=async()=>s?text((await git.readBlob({...opts,oid:index.get(file)})).blob):''
    let y=w===s?' ':!w?'D':!s?'A':'M'
    // Normalize Windows CRLF in text, but never replace the source index.
    if(s!==w&&(kind==='git-status'||cached==='work')){
      before=await staged()
      after=w?text(await readOnly.readFile(file)):''
      if(w&&s&&before!==null&&after===before)y=' '
    }
    const x=s===h?' ':!s?'D':!h?'A':'M'
    if(kind==='git-status'){
      if(x+y!=='  ')process.stdout.write(x+y+' '+file+'\0')
      continue
    }
    if(cached==='index'){
      if(x===' ')continue
      before=h?text((await git.readBlob({...opts,oid:head,filepath:file})).blob):''
      after=await staged()
    }else if(y===' '||!s)continue
    if(before===null||after===null){process.stdout.write('-\t-\t'+file+'\0');continue}
    const changes=diffLines(before,after,{timeout:1200,maxEditLength:20000})
    if(!changes)throw new Error('Git 差异超过检查上限')
    let add=0,remove=0
    for(const c of changes){if(c.added)add+=c.count;if(c.removed)remove+=c.count}
    process.stdout.write(add+'\t'+remove+'\t'+file+'\0')
  }
}
main().catch(e=>{
  console.error('只支持普通本机 Git 仓库。读取失败 · '+String(e.code||e.name).slice(0,60))
  process.exitCode=1
})
