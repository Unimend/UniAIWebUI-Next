import {spawn} from 'node:child_process'
import {dirname,join} from 'node:path'
import {lstatSync,realpathSync} from 'node:fs'
import {stripVTControlCharacters} from 'node:util'
import {check,directory} from '../common.js'
import {privateDirectory} from '../installation.js'

const shell='/bin/sh'
const npmRoot=join(dirname(dirname(process.execPath)),'lib/node_modules/npm')
const npmCLI=join(npmRoot,'bin/npm-cli.js')
const gitBins=['/Library/Developer/CommandLineTools/usr/bin/git','/Applications/Xcode.app/Contents/Developer/usr/bin/git']
const literal=path=>'(literal '+JSON.stringify(path)+')'
const sub=path=>'(subpath '+JSON.stringify(path)+')'
const outputLimit=24*1024

function program(path) {
  const st=lstatSync(path,{throwIfNoEntry:false})
  check(st?.isFile() && realpathSync(path)===path && !(st.mode&2) &&
    (st.uid===0 || st.uid===process.getuid()),'找不到可信的本机执行程序')
  return path
}

// Every path is supplied by the Runtime after preparing a brand new private
// tree. A model never supplies argv, PATH, a shell, credentials or an env.
function sandbox({base,bin,gitDir,npm,script,online,unityRoot,dev}) {
  const system='(subpath "/usr/lib") (subpath "/System/Library")'
  const readers=[...(npm?[npmRoot]:[]),...(unityRoot?[unityRoot]:[])]
  const tools=script?[shell,'/bin/bash','/bin/dash','/usr/bin/env','/bin/cat','/bin/cp',
    '/bin/mkdir','/bin/mv','/bin/rm','/usr/bin/touch','/usr/bin/printf','/bin/echo']:[]
  const executables=[bin,...tools].map(literal).join(' ')+(script?' '+sub(join(base,'work','node_modules')):'')
  const parents=new Set(['/','/usr','/usr/share','/usr/bin','/dev','/bin','/private','/private/etc','/etc'])
  for(const dir of [bin,base,...readers,...(gitDir?[gitDir]:[])])
    for(let p=dirname(dir);p!==dirname(p);p=dirname(p))parents.add(p)
  return [
    '(version 1)','(deny default)','(import "dyld-support.sb")',
    '(deny mach-lookup)','(deny network*)','(deny user-preference-read user-preference-write)',
    '(allow sysctl-read)','(allow process-info* (target self))','(allow signal (target self))',
    script?'(allow process-fork)':'(deny process-fork)',
    '(allow process-exec '+executables+')',
    '(allow file-map-executable '+[system,executables,...readers.map(sub)].join(' ')+')',
    '(allow file-read* file-test-existence '+[system,executables,...readers.map(sub)].join(' '),
    ' (subpath "/usr/share") (literal "/private/etc/localtime") (literal "/private/var/select/sh") (literal "/private/etc/ssl/openssl.cnf")',
    ' (literal "/dev/null") (literal "/dev/random") (literal "/dev/urandom"))',
    '(allow file-write-data (literal "/dev/null"))',
    '(allow file-read-metadata file-test-existence '+[...parents].map(literal).join(' ')+')',
    '(allow file-read* file-test-existence '+sub(base)+')',
    '(allow file-write* '+['work','tmp','home'].map(dir=>sub(join(base,dir))).join(' ')+')',
    ...(gitDir?[
      '(allow file-read* file-test-existence '+[literal(gitDir),
        ...['HEAD','index','packed-refs','shallow'].map(n=>literal(join(gitDir,n))),
        ...['refs','objects'].map(n=>sub(join(gitDir,n)))].join(' ')+')',
      '(deny file-read* file-test-existence (with errno ENOENT) '+
        ['config','config.worktree','hooks','info','modules','objects/info/alternates'].map(n=>sub(join(gitDir,n))).join(' ')+')'
    ]:[]),
    ...(dev?['(allow network-bind network-inbound '+literal(join(base,'tmp','dev.sock'))+')']:[]),
    ...(online?[
      '(allow file-read-metadata (literal "/var") (literal "/private/var") (literal "/private/var/run"))',
      '(allow file-read* (literal "/private/etc/hosts") (literal "/private/etc/resolv.conf")',
      ' (literal "/private/var/run/resolv.conf") (literal "/private/etc/services") (literal "/private/etc/ssl/cert.pem"))',
      '(allow mach-lookup (global-name "com.apple.system.opendirectoryd.libinfo") (global-name "com.apple.dnssd.service"))',
      '(allow network-outbound (literal "/private/var/run/mDNSResponder") (remote tcp "*:443"))'
    ]:[]),
    '(deny file-read* file-write* (subpath "/Library/Keychains") (subpath "/System/Library/Keychains"))'
  ].join('\n')
}

export function diagnostic(text,redactions=[]) {
  let result=stripVTControlCharacters(text).replace(/[\0-\x08\x0b-\x1f\x7f]/g,' ')
  for(const path of redactions)if(path)result=result.replaceAll(path,'.')
  const clean=result.replace(/-{5}BEGIN [^\n]*PRIVATE KEY-{5}[\s\S]*?(?:-{5}END [^\n]*PRIVATE KEY-{5}|$)/g,'〔已隐藏密钥〕')
    .split('\n').map(line=>
    /(?:BEGIN .*PRIVATE KEY|(?:password|keychain|api[_-]?key|access[_-]?token|secret|authorization|[_-]auth[_-]?token|bearer)\s*["']?[:= ]|\b(?:sk-|gh[pousr]_|github_pat_)[\w-]{10}|:\/\/[^/\s]+@)/i.test(line)?
      '〔已隐藏可能包含私密信息的诊断行〕':line).join('\n').trim()
  if(clean.length<=12000)return clean
  return (clean.slice(0,3200)+'\n〔中间输出已省略〕\n'+clean.slice(-8700)).toWellFormed()
}

function launch(base,job) {
  const work=join(base,'work'),home=join(base,'home'),tmp=join(base,'tmp')
  privateDirectory(base)
  for(const path of [work,home,tmp])privateDirectory(path)
  const env={
    HOME:home,CFFIXED_USER_HOME:home,TMPDIR:tmp,TMP:tmp,TEMP:tmp,
    PATH:[dirname(process.execPath),'/usr/bin','/bin'].join(':'),LANG:'en_US.UTF-8',LC_ALL:'en_US.UTF-8',
    CI:'true',NO_COLOR:'1',XDG_CONFIG_HOME:home,XDG_CACHE_HOME:home,XDG_DATA_HOME:home
  }
  const kind=job.kind,dev=kind==='dev',script=dev||kind==='test'||kind==='build',npm=!dev && (script||kind==='install')
  const online=job.online===true
  check(!online || kind==='install','仅明确授权的依赖安装可以联网')
  let bin,args,gitDir,unityRoot
  if(dev){
    bin=program(process.execPath)
    args=[join(work,'.uniai-dev.mjs')]
  }else if(npm){
    bin=program(process.execPath)
    program(npmCLI)
    Object.assign(env,{
      npm_config_cache:join(home,'cache'),npm_config_userconfig:'/dev/null',npm_config_globalconfig:join(home,'npm-global'),
      npm_config_registry:'https://registry.npmjs.org/',npm_config_script_shell:shell,
      npm_config_audit:'false',npm_config_fund:'false',npm_config_progress:'false',
      npm_config_update_notifier:'false',npm_config_ignore_scripts:'true',
      npm_config_fetch_retries:'0',npm_config_fetch_timeout:'30000',npm_config_offline:String(!online)
    })
    // Explicit run-script executes only the selected script. --ignore-scripts
    // suppresses pre/post hooks and also applies to all dependency installs.
    args=[npmCLI,'--ignore-scripts','--no-audit','--no-fund','--loglevel=warn',...(online?[]:['--offline']),
      ...(script?['run',kind]:['ci','--install-links'])]
  }else if(kind==='git-status'||kind==='git-diff'){
    const git=gitBins.find(p=>lstatSync(p,{throwIfNoEntry:false})?.isFile())
    check(git,'需要本机 Git（Xcode 或 Command Line Tools）')
    bin=program(git)
    gitDir=job.gitDir
    directory(gitDir)
    Object.assign(env,{GIT_OPTIONAL_LOCKS:'0',GIT_TERMINAL_PROMPT:'0',GIT_CONFIG_GLOBAL:'/dev/null',
      GIT_CONFIG_NOSYSTEM:'1',GIT_DIR:gitDir,GIT_WORK_TREE:work,GIT_NO_REPLACE_OBJECTS:'1',GIT_LITERAL_PATHSPECS:'1'})
    args=['--no-pager','--no-optional-locks','-c','core.hooksPath=/dev/null','-c','core.fsmonitor=false',
      '-c','core.preloadIndex=false','-c','core.untrackedCache=false','-c','diff.renames=false',
      ...(kind==='git-status'?['status','--porcelain=v1','-z','--no-renames','--ignore-submodules=all','--untracked-files=all','--']:
      ['diff','--no-ext-diff','--no-textconv','--no-renames','--ignore-submodules=all','--numstat','-z',...(job.cached?['--cached']:[]),'--'])]
  }else{
    check(kind==='unity' && job.unity,'未知工程操作')
    unityRoot=job.unity.root
    directory(unityRoot)
    bin=program(join(job.unity.runtime,'NetCoreRuntime/dotnet'))
    Object.assign(env,{DOTNET_CLI_HOME:home,DOTNET_CLI_TELEMETRY_OPTOUT:'1',DOTNET_MULTILEVEL_LOOKUP:'0',
      DOTNET_EnableDiagnostics:'0',COMPlus_EnableDiagnostics:'0',DOTNET_SYSTEM_GLOBALIZATION_INVARIANT:'1'})
    args=[join(job.unity.runtime,'DotNetSdkRoslyn/csc.dll'),'-noconfig','@'+join(tmp,'unity.rsp')]
  }
  const profile=sandbox({base,bin,gitDir,npm,script,online,unityRoot,dev})
  return {args:['-p',profile,bin,...args],cwd:work,env}
}

export function sandboxDev(base) {
  const {args,cwd,env}=launch(base,{kind:'dev'})
  const child=spawn('/usr/bin/sandbox-exec',args,{cwd,env,detached:true,stdio:['pipe','pipe','pipe']})
  child.stdin.on('error',()=>{})
  return child
}

// The entire process group belongs to this invocation. A cancelled or failed
// command and any background children cannot be reused as a dev server.
export async function sandboxProjectJob(base,job,signal) {
  signal?.throwIfAborted()
  if(process.platform==='win32')return (await import('../windows/jobs.js')).windowsJob(base,job,signal)
  check(process.platform==='darwin','工程执行需要 macOS 系统沙箱')
  const {args,cwd,env}=launch(base,job)
  const child=spawn('/usr/bin/sandbox-exec',args,{cwd,env,stdio:['ignore','pipe','pipe'],detached:true})
  const kill=()=>{
    if(!child.pid)return
    try{process.kill(-child.pid,'SIGKILL')}catch(error){if(error.code!=='ESRCH')child.kill('SIGKILL')}
  }
  let timedOut=false,overflow=false
  const duration=job.kind.startsWith('git-')?15000:job.kind==='install'?150000:90000
  const timeout=setTimeout(()=>{timedOut=true;kill()},duration)
  const stdout={head:[],tail:Buffer.alloc(0),bytes:0},stderr={head:[],tail:Buffer.alloc(0),bytes:0}
  let volume=0
  const limit=job.kind.startsWith('git-')?512*1024:outputLimit
  function capture(parts,data) {
    const first=Math.floor(limit/3)
    const take=Math.max(0,Math.min(first-parts.bytes,data.length))
    if(take)parts.head.push(data.subarray(0,take))
    if(take!==data.length)parts.tail=Buffer.concat([parts.tail,data.subarray(take)]).subarray(-(limit-first))
    volume+=data.length
    parts.bytes+=data.length
    if(volume>4*1024*1024&&!overflow){overflow=true;kill()}
  }
  const joinLog=parts=>Buffer.concat([...parts.head,
    ...(parts.bytes>limit?[Buffer.from('\n〔部分输出已省略〕\n')]:[]),parts.tail]).toString()
  child.stdout.on('data',chunk=>capture(stdout,chunk))
  child.stderr.on('data',chunk=>capture(stderr,chunk))
  const result=new Promise((resolve,reject)=>{
    child.once('error',reject)
    child.once('exit',kill)
    child.once('close',code=>resolve(code))
  })
  signal?.addEventListener('abort',kill,{once:true})
  if(signal?.aborted)kill()
  try {
    const code=await result
    signal?.throwIfAborted()
    const reason=timedOut?'执行超时，已停止':overflow?'输出超过上限，已停止':null
    return {ok:code===0&&!reason,exitCode:code,stdout:joinLog(stdout),
      stderr:joinLog(stderr),truncated:volume>limit,reason}
  }finally{
    clearTimeout(timeout)
    signal?.removeEventListener('abort',kill)
  }
}
