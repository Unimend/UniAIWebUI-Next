import {join} from 'node:path'
import {constants,copyFileSync,lstatSync,mkdirSync,readdirSync,realpathSync} from 'node:fs'
import {setImmediate} from 'node:timers/promises'
import {check,directory} from '../common.js'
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
  const tools=join(base,'tools'),git=join(tools,'repository'),bin=join(tools,'git','cmd')
  if(!lstatSync(tools,{throwIfNoEntry:false})){
    const root=join(process.env.ProgramFiles,'Git')
    const src=['mingw64','ucrt64','clang64'].map(p=>join(root,p,'bin')).find(p=>lstatSync(join(p,'git.exe'),{throwIfNoEntry:false})?.isFile())
    check(src,'请先在标准目录安装 64 位 Git for Windows')
    directory(src)
    prepareTools(base,{node:false,npm:false})
    mkdirSync(bin,{recursive:true})
    for(const file of readdirSync(src))if(/^(?:git\.exe|[^/\\]+\.dll)$/i.test(file)){
      copyFileSync(trustedFile(join(src,file)),join(bin,file),constants.COPYFILE_EXCL)
    }
    await metadata(job.gitDir,git,signal)
  }
  const work=join(base,'work')
  const env={GIT_OPTIONAL_LOCKS:'0',GIT_TERMINAL_PROMPT:'0',GIT_CONFIG_GLOBAL:join(tools,'empty.gitconfig'),
    GIT_CONFIG_NOSYSTEM:'1',GIT_DIR:git,GIT_WORK_TREE:work,GIT_NO_REPLACE_OBJECTS:'1',GIT_LITERAL_PATHSPECS:'1'}
  const args=['--no-pager','--no-optional-locks','-c','core.hooksPath='+join(tools,'empty-hooks'),'-c','core.fsmonitor=false',
    '-c','core.preloadIndex=false','-c','core.autocrlf=true','-c','core.untrackedCache=false','-c','diff.renames=false',
    ...(job.kind==='git-status'?['status','--porcelain=v1','-z','--no-renames','--ignore-submodules=all','--untracked-files=all','--']:
    ['diff','--no-ext-diff','--no-textconv','--no-renames','--ignore-submodules=all','--numstat','-z',...(job.cached?['--cached']:[]),'--'])]
  return captured(await selectBackend(base,'git',args,env,signal),signal,25000,512*1024)
}
