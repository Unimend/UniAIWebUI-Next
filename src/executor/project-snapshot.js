import {
  chmodSync,closeSync,constants,copyFileSync,fstatSync,lstatSync,mkdirSync,mkdtempSync,openSync,
  readFileSync,readdirSync,realpathSync,rmSync,symlinkSync,writeFileSync
} from 'node:fs'
import {tmpdir} from 'node:os'
import {dirname,join,relative,sep} from 'node:path'
import {setImmediate} from 'node:timers/promises'
import {check,directory,sha,windows,LOCAL} from '../common.js'
import {privateDirectory} from '../installation.js'
import {checkSources} from './workspace.js'
import {checkPaths,chooseProject,folded,info,pathIn,relativeName,rootOf,safeText} from './files.js'

const media=/\.(?:png|jpe?g|webp|gif|ico|woff2?|ttf|otf|avif)$/i
const skip=new Set(['node_modules','build','dist','out','coverage','vendor','temp','obj','library',
  'logs','deriveddata','usersettings','target','__pycache__','caches'])
const sid=st=>[st.dev,st.ino,st.ctimeMs,st.size,st.mode,st.nlink].join('/')
const within=(root,path)=>path===root||path.startsWith(root+sep)

export function eligible(path) {
  try {
    if(path.split('/').some(n=>skip.has(n.toLowerCase())))return false
    if(/(?:^|\/)(?:oauth|keychain|passwd|tokens?|apikey|secrets?|credentials?)(?:[._-]|$)|\.(?:crt|cer|pfx|p8|der|jks|p7b|mobileprovision|db|bak)$/i.test(path))return false
    relativeName(media.test(path)?path.replace(media,'.asset'):path)
    return true
  } catch{return false}
}

export function scratch(project) {
  const path=rootOf(project)
  check(chooseProject(path).folder===project.folder,'工程身份已变化')
  const tmp=windows?join(dirname(LOCAL),'jobs'):realpathSync(tmpdir())
  if(windows)privateDirectory(tmp,true)
  check(!within(path,tmp),'临时目录与工程目录不能重合')
  const base=mkdtempSync(join(tmp,'uniai-tools-'))
  const id=privateDirectory(base)
  const drop=()=>{
    if(info(base)&&privateDirectory(base)===id)rmSync(base,{force:true,recursive:true,maxRetries:2})
  }
  try{
    for(const name of ['tmp','home','work'])mkdirSync(join(base,name),{mode:0o700})
    return {base,work:join(base,'work'),id,drop}
  }catch(err){drop();throw err}
}

export function checkedBytes(path,st) {
  check(st.isFile()&&st.nlink===1&&st.size<=12*1024*1024&&realpathSync(path)===path,'副本只支持 12 MiB 内的普通文件')
  const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
  try {
    check(sid(fstatSync(fd))===sid(st),'复制前文件已变更')
    const body=readFileSync(fd)
    check(sid(fstatSync(fd))===sid(st)&&body.length===st.size&&sid(lstatSync(path))===sid(st),'复制期间源文件已变化')
    return body
  }finally{closeSync(fd)}
}

export const privateText=body=>{
  const text=body.toString('utf8')
  if(!body.equals(Buffer.from(text)))return true
  try {
    // Large JSON lock files use the same checks as small model-facing files.
    for(let i=0;i<text.length;) {
      let end=Math.min(i+32768,text.length)
      if(end<text.length&&/[\ud800-\udbff]/.test(text[end-1]))end++
      safeText(text.slice(i,end))
      if(end===text.length)break
      i=end-512
      if(/[\udc00-\udfff]/.test(text[i]))i--
    }
    return /(?:[_-]auth[_-]?token|BEGIN [A-Z ]+ PRIVATE KEY|https?:\/\/[^\s"/:@]+:[^\s"/]+@)/i.test(text)
  }catch{return true}
}

function overlay(ws,project) {
  if(!ws)return new Map()
  check(ws.project.path===project.path&&ws.project.folder===project.folder,'候选副本与当前项目不一致')
  checkSources(project,ws.b)
  const files=ws.authors().filter(t=>t.id==='manager'||t.status==='done').flatMap(t=>t.outputs??[])
  checkPaths(files.map(f=>f.name))
  const values=new Map()
  for(const f of files) {
    check(eligible(f.name),'候选包含构建范围外的文件')
    if(f.kind==='dir'){
      directory(pathIn(ws.outputDir(f.actor,f.attempt),f.name))
      values.set(f.name,{dir:true})
      continue
    }
    const text=ws.read(f.name)
    check((text===null?null:sha(text))===f.hash,'候选文件版本已变更')
    values.set(f.name,text)
  }
  return values
}

// No ~/.npm, .npmrc, .env, Git credentials, native home, symlinks or files
// reachable through another project are brought into script work copies.
export async function snapshotProject(ctx,{project,ws,signal,tool,online}) {
  const root=rootOf(project)
  const overrides=overlay(ws,project),files=new Map(),versions=new Map(),omitted=new Set()
  const scope=path=>eligible(path) &&
    (online?['package.json','package-lock.json'].includes(path):
    tool==='unity'?(path==='Assets'||path.startsWith('Assets/')||path==='ProjectSettings'||
      path==='ProjectSettings/ProjectVersion.txt'):true)
  const mark=(name,st)=>versions.set(name,sid(st))
  let bytes=0,count=0
  function put(path,body,executable=false) {
    bytes+=body.length
    check(bytes<=128*1024*1024&&files.size<16384,'工程副本过大，请选择更小的工程目录')
    check(!files.has(folded(path)),'副本存在同名文件')
    const dest=join(ctx.work,path)
    mkdirSync(dirname(dest),{mode:0o700,recursive:true})
    writeFileSync(dest,body,{mode:executable?0o700:0o600,flag:'wx'})
    files.set(folded(path),[path,sha(body),executable])
  }
  async function tree(dir,name='') {
    signal?.throwIfAborted()
    const st=lstatSync(dir)
    check(st.isDirectory()&&realpathSync(dir)===dir&&name.split('/').length<48,'拒绝链接或过深的目录')
    mark(name,st)
    for(const entry of readdirSync(dir,{withFileTypes:true})) {
      if(++count%64===0)await setImmediate(undefined,{signal})
      check(count<=40000,'工程目录过大，请选择较小子工程')
      const path=name?name+'/'+entry.name:entry.name
      // Only the fixed read-only Git invocation sees ignore patterns.
      const ignore=tool?.startsWith('git-')&&entry.isFile()&&entry.name==='.gitignore'
      if(!ignore&&!scope(path)||tool==='unity'&&!entry.isDirectory()&&!path.endsWith('.cs')&&path!=='ProjectSettings/ProjectVersion.txt')continue
      const source=join(dir,entry.name)
      if(entry.isDirectory()){await tree(source,path);continue}
      if(!entry.isFile()){omitted.add(path);continue}
      const current=lstatSync(source)
      mark(path,current)
      if(overrides.has(path))continue
      if(current.nlink!==1||!current.isFile()||current.size>12*1024*1024){omitted.add(path);continue}
      const body=checkedBytes(source,current)
      if(!media.test(path)&&privateText(body)){omitted.add(path);continue}
      put(path,body,!!(current.mode&0o111))
    }
  }
  await tree(root)
  for(const [path,text] of overrides)if(scope(path)&&text!==null){
    if(text?.dir){
      mkdirSync(join(ctx.work,path),{mode:0o700,recursive:true})
      continue
    }
    const body=Buffer.from(text)
    check(!privateText(body),'候选中含私密材料，无法运行')
    put(path,body)
  }
  async function verify() {
    signal?.throwIfAborted()
    check(rootOf(project)===root&&privateDirectory(ctx.base)===ctx.id,'执行期间工程身份发生变化')
    let index=0
    for(const [name,stamp] of versions) {
      if(++index%200===0)await setImmediate(undefined,{signal})
      const current=info(join(root,name))
      check(current&&stamp===sid(current),'执行期间工程源文件已变化，请重新检查')
    }
    check(JSON.stringify([...overrides])===JSON.stringify([...overlay(ws,project)]),'执行期间候选版本已变化，请重新检查')
  }
  const hash=sha(JSON.stringify([...files.values()].sort(([a],[b])=>a.localeCompare(b))))
  const key=sha(JSON.stringify([root,project.folder,files.get('package.json'),files.get('package-lock.json')]))
  return {hash,key,omitted,files,verify}
}

// Use a distinct physical copy on each run. Preserve only links within
// node_modules (not a global npm, pnpm store, live project or user account).
export async function copyDependencies(src,work,signal) {
  if(!info(src))return false
  const id=directory(src),dest=join(work,'node_modules')
  const links=[]
  let count=0,bytes=0
  async function tree(dir,out,depth) {
    check(depth<64&&realpathSync(dir)===dir,'依赖目录路径无效')
    mkdirSync(out,{mode:0o700})
    for(const entry of readdirSync(dir,{withFileTypes:true})) {
      if(++count%32===0)await setImmediate(undefined,{signal})
      check(count<120000,'依赖数量过多，无法建立隔离副本')
      if((entry.name.startsWith('.')&&entry.name!=='.bin')||
        /^(?:credentials?|secrets?|password|id_rsa|auth|tokens?)(?:\.|$)|\.(?:pem|key|p12|pfx|jks|mobileprovision)$/i.test(entry.name))continue
      const file=join(dir,entry.name),to=join(out,entry.name)
      if(entry.isDirectory()){await tree(file,to,depth+1);continue}
      if(entry.isSymbolicLink()){
        check(!windows,'Windows 不复制依赖目录链接，请改用隔离安装')
        const target=realpathSync(file)
        check(within(src,target),'依赖链接指向目录外，请改用隔离安装')
        links.push([to,join(dest,relative(src,target))])
        continue
      }
      const st=lstatSync(file)
      check(st.isFile()&&st.nlink===1&&realpathSync(file)===file,'依赖包含外部链接或特殊文件')
      bytes+=st.size
      check(bytes<=1024*1024*1024,'依赖超过 1 GiB，无法建立隔离副本')
      copyFileSync(file,to,constants.COPYFILE_EXCL|constants.COPYFILE_FICLONE)
      check(sid(lstatSync(file))===sid(st)&&realpathSync(file)===file,'依赖复制时已变化')
      chmodSync(to,st.mode&0o111?0o700:0o600)
    }
  }
  await tree(src,dest,0)
  for(const [link,target] of links) {
    if(!info(target))continue
    symlinkSync(relative(dirname(link),target),link)
  }
  check(directory(src)===id,'依赖目录已发生变化')
  return true
}
