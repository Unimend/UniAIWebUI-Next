import {join} from 'node:path'
import {readFileSync} from 'node:fs'
import {check,directory} from '../common.js'
import {privateDirectory} from '../installation.js'
import {info,rootOf} from './files.js'
import {scratch,snapshotProject,eligible,copyDependencies} from './project-snapshot.js'
import {diagnostic,sandboxProjectJob} from './project-sandbox.js'
import {previewProject,closePreviews} from './project-preview.js'
import {viteDev} from './project-dev.js'
import {unityJob} from './project-unity.js'

export const projectTools=Object.freeze({
  test:'运行 npm 测试',build:'运行 npm 构建',install:'隔离安装依赖',
  preview:'启动本机预览',dev:'Vite 开发服务','git-status':'查看 Git 状态','git-diff':'查看 Git 差异统计',
  unity:'编译 Unity C# 脚本'
})

const cache=new Map()
const lifetime=30*60*1000
let running=0

function expire(item) {
  clearTimeout(item.timer)
  if(cache.get(item.key)===item)cache.delete(item.key)
  item.expired=true
  if(!item.active)item.ctx.drop()
}

function retain(ctx,key) {
  if(cache.has(key))expire(cache.get(key))
  if(cache.size>=4)expire(cache.values().next().value)
  const item={ctx,key,active:0,expiresAt:Date.now()+lifetime}
  item.timer=setTimeout(()=>expire(item),lifetime)
  item.timer.unref()
  cache.set(key,item)
  return item.expiresAt
}

async function dependencies(project,ctx,key,signal) {
  const item=cache.get(key)
  if(item&&item.expiresAt>Date.now()) {
    check(privateDirectory(item.ctx.base)===item.ctx.id,'隔离安装目录已变化')
    item.active++
    try {
      await copyDependencies(join(item.ctx.work,'node_modules'),ctx.work,signal)
      return '隔离安装缓存'
    }finally{
      item.active--
      if(item.expired&&!item.active)item.ctx.drop()
    }
  }
  if(item)expire(item)
  return await copyDependencies(join(rootOf(project),'node_modules'),ctx.work,signal)?'工程已有依赖副本':'未复制依赖'
}

function manifest(work,name) {
  const path=join(work,name)
  if(!info(path))return
  try{
    const data=JSON.parse(readFileSync(path,'utf8'))
    if(data && typeof data==='object' && !Array.isArray(data))return data
  }catch{}
  throw new Error(name+' 不是可用的 JSON 对象')
}

function lockfile(work,pkg,online) {
  const lock=manifest(work,'package-lock.json')
  check(lock&&[2,3].includes(lock.lockfileVersion)&&lock.packages?.[''],'需要 package-lock.json v2 或 v3')
  if(!online)return
  // The network grant is for npm's public registry only. Do not accept
  // VCS, workspace links, alternate registries, proxy URLs or missing SRI.
  function registrySpecs(record) {
    for(const field of ['dependencies','devDependencies','optionalDependencies','peerDependencies']) {
      for(const [name,spec] of Object.entries(record[field]??{})) {
        check(/^(?:@[\w.-]+\/)?[\w.-]+$/.test(name)&&name!=='.'&&name!=='..'&&
          typeof spec==='string'&&(/^[0-9a-zA-Z.*+~^<>=|\s_-]+$/.test(spec)||
          /^npm:(?:@[\w.-]+\/)?[\w.-]+(?:@[0-9a-zA-Z.*+~^<>=|\s_-]+)?$/.test(spec)),
          '联网安装不接受私有仓库、外部链接或本地依赖')
      }
    }
  }
  check(!pkg.workspaces,'联网安装暂不支持多工作区项目')
  registrySpecs(pkg)
  for(const [name,item] of Object.entries(lock.packages)) {
    check(item&&typeof item==='object','依赖清单记录无效')
    registrySpecs(item)
    if(!name)continue
    check(name.startsWith('node_modules/')&&!item.link&&typeof item.resolved==='string'&&
      /^https:\/\/registry\.npmjs\.org\/(?:@[\w.-]+\/)?[\w.-]+\/-\/[\w.+-]+\.tgz$/.test(item.resolved)&&
      /^sha512-[a-zA-Z0-9+/]{86}==$/.test(item.integrity),'联网安装仅接受来自 npm 官方仓库且含 SHA-512 校验值的锁定依赖')
  }
}

async function git(ctx,tool,project,snapshot,signal) {
  const gitDir=join(rootOf(project),'.git')
  check(info(gitDir)?.isDirectory(),'当前目录不是独立的本机 Git 仓库')
  const id=directory(gitDir),rows=[]
  let backend
  for(const cached of tool==='git-diff'?[true,false]:[false]){
    const response=await sandboxProjectJob(ctx.base,{kind:tool,cached,gitDir},signal)
    backend=response.backend
    if(!response.ok)return response
    check(!response.truncated,'Git 输出太长，请缩小工程范围')
    for(const record of response.stdout.split('\0')) {
      if(!record)continue
      const item=tool==='git-status'?/^(.{2}) ([^\r\n]+)$/.exec(record):/^([\d-]+\t[\d-]+)\t([^\r\n]+)$/.exec(record)
      if(!item||!eligible(item[2])||snapshot.omitted.has(item[2]))continue
      rows.push(tool==='git-status'?item[0]:((cached?'暂存区 ':'工作区 ')+item[0]))
    }
  }
  check(directory(gitDir)===id,'Git 仓库在执行时发生变化')
  const header=tool==='git-status'?'Git 状态 · 暂存区/工作区':'Git 差异 · 新增行数 / 删除行数（不含未跟踪文件）'
  return {ok:true,backend,exitCode:0,stdout:[header,...(rows.length?rows:['范围内没有变化'])].join('\n'),stderr:''}
}

export async function closeProjectTools(){
  for(const item of cache.values())expire(item)
  await closePreviews()
}

// The caller owns per-project authorization and command idempotency. The
// model's interface supplies only a tool id. No command-line parameters,
// working directories or dependency sources are accepted from the browser.
export async function runProjectTool(options) {
  const {project,tool,ws,signal,online=false,keepPreview=false}=options
  check(typeof tool==='string'&&Object.hasOwn(projectTools,tool)&&
    Object.keys(options).every(n=>['project','tool','ws','signal','online','keepPreview'].includes(n)),'未知工程操作或额外参数')
  check(typeof online==='boolean'&&(!online||tool==='install'&&!ws),'联网只支持用户另行确认的单次隔离安装')
  check(typeof keepPreview==='boolean'&&(!keepPreview||tool==='preview'||tool==='dev'),'仅预览可保留本机服务')
  check(process.platform==='darwin'||process.platform==='win32','工程工具需要 macOS 或 Windows')
  check(running<4,'当前正在运行的工程操作较多，请稍后重试')
  signal?.throwIfAborted()
  const start=Date.now(),ctx=scratch(project)
  const fromGit=tool.startsWith('git-')
  const redact=text=>diagnostic(text,[ctx.base,project.path])
  let saved=false,hash,preview,dependencySource
  running++
  try{
    const snap=await snapshotProject(ctx,{project,ws:fromGit?undefined:ws,signal,tool,online})
    hash=snap.hash
    signal?.throwIfAborted()
    let result,description,cacheExpiresAt
    if(fromGit) {
      result=await git(ctx,tool,project,snap,signal)
    }else if(tool==='dev'){
      const pkg=manifest(ctx.work,'package.json')
      check(pkg && /^vite(?: dev)?$/.test(pkg.scripts?.dev?.trim?.()??''),'开发服务目前支持 scripts.dev 为 vite 的项目。静态或构建结果请点「本机预览」。')
      dependencySource=await dependencies(project,ctx,snap.key,signal)
      check(info(join(ctx.work,'node_modules','vite','package.json'))?.isFile(),'需要项目已安装的 Vite，请先运行隔离安装')
      const page=await viteDev(ctx,{keepPreview:true,signal})
      preview=page.preview
      description=[page.output,dependencySource,'运行隔离副本，修改后请重新启动开发服务'].join(' · ')
      result={ok:true,exitCode:0,stderr:'',stdout:''}
    }else if(tool==='unity'){
      const job=unityJob(ctx,snap)
      description='Unity '+job.unity.version+' · Roslyn 单程序集检查 '+job.unity.total+' 个 C# 文件，未启动编辑器或导入资源'
      result=await sandboxProjectJob(ctx.base,job,signal)
    }else{
      const pkg=manifest(ctx.work,'package.json')
      const kind=tool==='preview'?'build':tool
      const script=Object.hasOwn(pkg?.scripts??{},kind)&&typeof pkg.scripts[kind]==='string'&&pkg.scripts[kind].trim()
      if(tool==='install') {
        check(pkg,'需要可用的 package.json')
        lockfile(ctx.work,pkg,online)
        description=(online?'已允许本次联网':'离线')+' npm ci · 禁用安装钩子'
      }else if(tool!=='preview'||script){
        check(script,'请在 package.json 中声明 scripts.'+kind)
        dependencySource=await dependencies(project,ctx,snap.key,signal)
        description='npm run '+kind+' · '+dependencySource+' · 禁用外网'
      }
      if(tool!=='preview'||script)result=await sandboxProjectJob(ctx.base,{kind,online},signal)
      if(tool==='preview'&&(!result||result.ok)){
        const page=await previewProject(ctx.work,{built:!!script,keepPreview,signal})
        preview=page.preview
        description=[description,page.output].filter(Boolean).join('\n')
        result??={ok:true,exitCode:0,stderr:'',stdout:''}
      }
    }
    await snap.verify()
    signal?.throwIfAborted()
    if(tool==='dev'){
      if(keepPreview)saved=true
      else {await preview.close();preview=undefined}
    }
    if(tool==='install'&&result.ok){
      cacheExpiresAt=retain(ctx,snap.key)
      saved=true
      description+=' · 仅此工程、同一清单，至多复用 30 分钟'
    }
    const omitted=snap.omitted.size?'未复制 '+snap.omitted.size+' 项特殊、过大或疑似私密的文件':''
    const log=redact([description,result.backend,omitted,result.reason,result.stdout,result.stderr].filter(Boolean).join('\n'))
    const truncated=result.truncated||log.includes('〔中间输出已省略〕')
    return {tool,ok:result.ok,exitCode:result.exitCode,ms:Date.now()-start,hash,
      output:(log||(result.ok?'操作完成':'工程操作未完成'))+(truncated?'\n〔部分输出已省略〕':''),
      ...(truncated?{truncated:true}:{}),...(dependencySource?{dependencySource}:{}),...(snap.omitted.size?{omitted:snap.omitted.size}:{}),
      ...(cacheExpiresAt?{cacheExpiresAt}:{}),...(preview?{preview}:{})}
  }catch(error) {
    await preview?.close()
    signal?.throwIfAborted()
    return {tool,ok:false,exitCode:null,hash,ms:Date.now()-start,output:redact(error.message||'工程操作失败')}
  }finally{
    running--
    if(!saved)ctx.drop()
  }
}
