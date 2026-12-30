import {join} from 'node:path'
import {constants,copyFileSync,lstatSync,mkdirSync,readdirSync,realpathSync} from 'node:fs'
import {setImmediate} from 'node:timers/promises'
import {check,directory,ROOT,RUNTIME} from '../common.js'
import {prepareTools,trustedFile,selectBackend,captured} from './process.js'

// The only repository data available to Git is a throwaway read-only view.
// No user or local config, hooks, credentials, submodules or object alternates.
async function metadata(root,dir,signal){
  let count=0,size=0
  const entries=new Set(['HEAD','index','packed-refs','shallow','refs','objects'])
  async function walk(src,dest,prefix=''){
    const id=directory(src)
    mkdirSync(dest)
    for(const ent of readdirSync(src,{withFileTypes:true})){
      if(++count%64===0)await setImmediate(undefined,{signal})
      check(count<=32000&&prefix.length<512,'Git 数据过多，无法生成只读副本')
      const path=prefix+ent.name
      if(!prefix&&!entries.has(ent.name))continue
      if(prefix==='objects/'&&!/^(?:[a-f0-9]{2}|pack)$/.test(ent.name))continue
      if(prefix==='objects/pack/'&&!/^pack-[0-9a-f]{40,64}\.(?:idx|pack)$/.test(ent.name))continue
      if(prefix.startsWith('objects/')&&prefix!=='objects/'&&prefix!=='objects/pack/'&&!/^[0-9a-f]{38,62}$/.test(ent.name))continue
      const srcFile=join(src,ent.name),out=join(dest,ent.name)
      if(ent.isDirectory()){await walk(srcFile,out,path+'/');continue}
      const st=lstatSync(srcFile)
      check(st.isFile()&&st.nlink===1&&realpathSync.native(srcFile)===srcFile,'Git 元数据包含链接或特殊文件')
      size+=st.size
      check(size<=256*1024*1024,'Git 元数据超过 256 MiB，无法生成只读副本')
      copyFileSync(srcFile,out,constants.COPYFILE_EXCL)
      const now=lstatSync(srcFile)
      check(st.ino===now.ino&&st.size===now.size&&st.ctimeMs===now.ctimeMs,'复制时 Git 数据已变化')
    }
    check(id===directory(src),'Git 元数据已改变')
  }
  await walk(root,dir)
  mkdirSync(join(dir,'refs'),{recursive:true})
}
export async function gitJob(base,job,signal){
  const tools=join(base,'tools'),file=join(tools,'git-reader.mjs')
  if(!lstatSync(tools,{throwIfNoEntry:false})){
    prepareTools(base,{npm:false})
    for(const name of ['git.cjs','diff.cjs'])copyFileSync(trustedFile(join(RUNTIME,'reader',name)),join(tools,name),constants.COPYFILE_EXCL)
    copyFileSync(trustedFile(join(ROOT,'src','windows','git-reader.mjs')),file,constants.COPYFILE_EXCL)
    await metadata(job.gitDir,join(tools,'repository'),signal)
  }
  const args=[file,job.kind,job.cached?'index':'work']
  return captured(await selectBackend(base,'node',args,{},signal),signal,25000,512*1024)
}
