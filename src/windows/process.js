import {spawn} from 'node:child_process'
import {basename,dirname,join} from 'node:path'
import {copyFileSync,cpSync,existsSync,lstatSync,mkdirSync,mkdtempSync,realpathSync,writeFileSync} from 'node:fs'
import {check,directory,LOCAL,RUNTIME,windows} from '../common.js'
import {privateDirectory} from '../installation.js'
import {component,verifiedComponent,ensureComponent} from './components.js'

// Never obtain an executable, shell arguments or an environment from the UI.
const toolsDir=base=>join(base,'tools')
export function trustedFile(path){
  const stat=lstatSync(path,{throwIfNoEntry:false})
  check(stat?.isFile() && !stat.isSymbolicLink() && realpathSync.native(path)===path,'工程运行组件缺失或已被替换 · '+basename(path))
  return path
}
export function copyTool(src,dest){
  directory(src)
  cpSync(src,dest,{recursive:true,force:false,errorOnExist:true,filter:p=>{
    const s=lstatSync(p)
    check((s.isDirectory()||s.isFile())&&!s.isSymbolicLink(),'工程运行组件类型有误')
    return true
  }})
}
export function prepareTools(base,{node=true,npm=true}={}){
  check(windows && dirname(base)===join(dirname(LOCAL),'jobs') && /^uniai-tools-[a-zA-Z0-9_-]{6,36}$/.test(basename(base)),'仅允许在本次任务副本中运行')
  for(const path of [dirname(base),base,...['work','home','tmp'].map(p=>join(base,p))])privateDirectory(path)
  const tools=toolsDir(base)
  mkdirSync(tools,{mode:0o700})
  if(node)copyFileSync(trustedFile(process.execPath),join(tools,'node.exe'))
  if(npm){
    copyTool(join(RUNTIME,'npm'),join(tools,'npm'))
    writeFileSync(join(tools,'npm.cmd'),'@"%~dp0node.exe" "%~dp0npm\\bin\\npm-cli.js" %*\r\n',{flag:'wx'})
  }
  return tools
}
export function jobEnv(base){
  const home=join(base,'home'),tmp=join(base,'tmp'),sys=process.env.SystemRoot
  const cmd=join(sys,'System32','cmd.exe')
  const drive=home.slice(0,2)
  return {
    SystemRoot:sys,windir:sys,SystemDrive:sys.slice(0,2),ComSpec:cmd,
    HOME:home,HOMEDRIVE:drive,HOMEPATH:home.slice(2),USERPROFILE:home,
    TEMP:tmp,TMPDIR:tmp,TMP:tmp,UNIAI_CHECK_TEMP:tmp,APPDATA:home,LOCALAPPDATA:home,
    PATH:[toolsDir(base),join(sys,'System32')].join(';'),PATHEXT:'.COM;.EXE;.BAT;.CMD',
    NODE_OPTIONS:'--preserve-symlinks --preserve-symlinks-main',NODE_DISABLE_COLORS:'1',NO_COLOR:'1',CI:'true',LANG:'en_US.UTF-8',
    npm_config_cache:join(home,'cache'),npm_config_userconfig:join(home,'empty.npmrc'),
    npm_config_globalconfig:join(home,'global.npmrc'),npm_config_script_shell:cmd,
    npm_config_audit:'false',npm_config_fund:'false',npm_config_progress:'false',
    npm_config_update_notifier:'false',npm_config_ignore_scripts:'true',
    npm_config_fetch_retries:'0',npm_config_offline:'true',npm_config_registry:'https://registry.npmjs.org/'
  }
}
function appContainer(base,kind,args,extra){
  const helper=trustedFile(join(RUNTIME,'ProjectHost.exe'))
  const env={...jobEnv(base),...extra,LOCALAPPDATA:process.env.LOCALAPPDATA}
  // Node's built-in test runner normally starts each test file over
  // another set of Windows pipes. Run its files in the same *sandboxed*
  // Node process on AppContainer. The OS isolation and Job still apply.
  if(kind==='node'&&args.at(-1)==='test')env.NODE_OPTIONS+=' --test-isolation=none'
  return {bin:helper,cwd:base,args:[kind,...args],env,label:'Windows AppContainer'}
}
const quote=JSON.stringify
// The Codex CLI receives an explicit MXC requirement, never a preference
// that could silently choose a weaker Windows implementation. No login,
// user CODEX_HOME, model, shell profile or project .codex configuration.
function codexMxc(base,bin,kind,args,extra){
  const tools=toolsDir(base),config=mkdtempSync(join(base,'policy-'))
  const work=join(base,'work')
  const exe=join(tools,{node:'node.exe',unity:'unity/NetCoreRuntime/dotnet.exe'}[kind])
  const env={...jobEnv(base),...extra,CODEX_HOME:config,CODEX_SQLITE_HOME:config}
  const grants=[[':minimal','read'],[process.env.SystemRoot,'read'],[tools,'read'],[work,'write'],[join(base,'home'),'write'],[join(base,'tmp'),'write']]
  const policy=['default_permissions = "uniai"','approval_policy = "never"','check_for_update_on_startup = false',
    '[windows]','sandbox = "mxc"','[analytics]','enabled = false','[feedback]','enabled = false',
    '[permissions.uniai.filesystem]',...grants.map(([p,v])=>quote(p)+' = '+quote(v)),
    '[permissions.uniai.network]','enabled = false','[shell_environment_policy]','inherit = "all"',''].join('\n')
  writeFileSync(join(config,'config.toml'),policy,{flag:'wx',mode:0o600})
  return {bin,cwd:work,args:['--no-daemon','-c','windows.sandbox="mxc"','sandbox','--include-managed-config','--permission-profile','uniai','--',exe,...args],
    env,label:'Codex MXC'}
}
export function start(spec) {
  const {bin,env,cwd,args}=spec
  directory(cwd)
  const child=spawn(bin,args,{cwd,env,windowsHide:true,stdio:['pipe','pipe','pipe']})
  child.stdin.on('error',()=>{})
  return child
}
export function stop(spec,child){
  if(child.exitCode!==null||child.killed)return
  if(spec.label!=='Windows AppContainer')return child.kill()
  // Give the launcher a chance to tear down *all* processes and its
  // temporary profile. Closing the launcher also closes the Job handle.
  try{writeFileSync(join(spec.cwd,'stop'),'',{flag:'wx'})}catch{}
  const force=setTimeout(()=>{if(child.exitCode===null)child.kill()},3500)
  force.unref()
  child.once('close',()=>clearTimeout(force))
}
export async function captured(spec,signal,duration=120000,limit=24*1024){
  signal?.throwIfAborted()
  const child=start(spec)
  let timedOut=false,truncated=false,overflow=false,bytes=0
  const cancel=()=>stop(spec,child)
  function capture(stream){
    const first=Math.floor(limit/3),parts=[]
    let count=0,tail=Buffer.alloc(0)
    stream.on('data',buffer=>{
      const head=Math.max(0,Math.min(first-count,buffer.length))
      if(head)parts.push(buffer.subarray(0,head))
      if(head<buffer.length)tail=Buffer.concat([tail,buffer.subarray(head)]).subarray(first-limit)
      count+=buffer.length
      if(count>limit)truncated=true
      bytes+=buffer.length
      if(bytes>4*1024*1024&&!overflow){overflow=true;cancel()}
    })
    return ()=>Buffer.concat([...parts,...(count>limit?[Buffer.from('\n〔部分输出已省略〕\n')]:[]),tail]).toString('utf8')
  }
  const stdout=capture(child.stdout),stderr=capture(child.stderr)
  const timer=setTimeout(()=>{timedOut=true;cancel()},duration)
  signal?.addEventListener('abort',cancel,{once:true})
  child.stdin.end()
  try{
    const code=await new Promise((resolve,reject)=>{
      child.once('close',resolve)
      child.once('error',reject)
    })
    signal?.throwIfAborted()
    return {ok:code===0&&!timedOut&&!overflow,exitCode:code,truncated,stdout:stdout(),stderr:stderr(),backend:spec.label,
      ...(overflow?{reason:'输出超过上限，已停止'}:timedOut?{reason:'操作超时，已终止隔离进程'}:{})}
  }finally{
    clearTimeout(timer)
    signal?.removeEventListener('abort',cancel)
  }
}

// Tests and normal startup use the same harmless compatibility probe. A
// failed real workload is never sent to a different backend or retried.
let support
export async function probeCodex(base,signal){
  const folder=join(dirname(LOCAL),'components')
  if(!existsSync(component(folder,'codex')))return {ok:false,reason:'未安装 Codex'}
  await ensureComponent(folder,'codex',{signal})
  const policy=codexMxc(base,verifiedComponent(folder,'codex'),'node',['--version'],{})
  const result=await captured(policy,signal,20000)
  return {...result,ok:result.ok && result.stdout.trim()===process.version}
}
export async function selectBackend(base,kind,args,extra,signal){
  const folder=join(dirname(LOCAL),'components')
  if(existsSync(component(folder,'codex')) && support===undefined && kind==='node'){
    const probe=await probeCodex(base,signal)
    support=probe.ok
  }
  if(support)return codexMxc(base,verifiedComponent(folder,'codex'),kind,args,extra)
  return appContainer(base,kind,args,extra)
}
