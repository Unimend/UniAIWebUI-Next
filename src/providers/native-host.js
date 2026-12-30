// The only networked executables are pinned vendor clients. Never pass
// the parent environment, worktree, browser input, or a login secret to exec.
import {execFileSync,spawn} from 'node:child_process'
import {closeSync,constants,fstatSync,lstatSync,openSync,readSync,realpathSync,readFileSync,writeFileSync,mkdirSync} from 'node:fs'
import {createHash} from 'node:crypto'
import {homedir} from 'node:os'
import {dirname,join} from 'node:path'
import {check,owned,windows} from '../common.js'
import {managedCodex} from '../managed-codex.js'
import {nativeInvocation,verifyNativePair} from './native-isolation.js'
import {prepareGrok,pointAtGrokHost} from './grok-launch.js'
import {grokDirectory,grokVersion,grokRuntime} from './grok-runtime.js'
import {forExistingCodex} from './codex-existing.js'
import {grokIPC} from './grok-ipc.js'

const win=windows?await import('../windows/native.js'):null
const googleDigest='04122726aecd3b9da4511a490d336ef3357a3771a228763305dc5b279cf9d28e'
const googleVersion='1.6.3'
const googleMissing='需要已核签的 Antigravity CLI '+googleVersion+'。未使用其他安装，也未读取个人配置。'
export {grokVersion}
export const grokDigest='f2bcda2e0fa5c9a0606d3e52f75ffe0956ee2c999265bbe5273b42c9e0cbf5c0'
export const grokPath=join(grokDirectory,'grok')
const grokMissing='需要已核签的 Grok CLI '+grokVersion+'。请在此安装目录执行 npm run setup:grok。不会启动 Grok Build 或使用个人登录。'
const checked=new Map()
const fileKey=s=>[s.dev,s.ino,s.mode,s.size,s.ctimeNs,s.mtimeNs,s.nlink].join('/')
function verifiedProgram(path,digest,requirement,missing){
  try {
    const stat=lstatSync(path,{bigint:true})
    check(stat.isFile() && stat.uid===BigInt(process.getuid()) && stat.nlink===1n && (stat.mode&0o100n) &&
      !(stat.mode&0o022n) && stat.size>0n && stat.size<400000000n && realpathSync(path)===path,missing)
    const key=fileKey(stat)
    if (checked.get(path)===key) return path
    const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
    try {
      check(fileKey(fstatSync(fd,{bigint:true}))===key,missing)
      const hash=createHash('sha256'),buffer=Buffer.allocUnsafe(1024*1024)
      let n,bytes=0
      while ((n=readSync(fd,buffer))) {
        bytes+=n
        check(bytes<=Number(stat.size),missing)
        hash.update(buffer.subarray(0,n))
      }
      check(hash.digest('hex')===digest && fileKey(fstatSync(fd,{bigint:true}))===key,missing)
    } finally { closeSync(fd) }
    execFileSync('/usr/bin/codesign',['--verify','--strict',
      '-R=anchor apple generic and '+requirement,path],
      {stdio:'ignore',env:{LANG:'C'},timeout:12000})
    check(fileKey(lstatSync(path,{bigint:true}))===key,missing)
    checked.set(path,key)
    return path
  } catch { throw new Error(missing) }
}

function geminiProgram(){
  return verifiedProgram(join(homedir(),'.local','bin','agy'),googleDigest,
    'certificate leaf[subject.OU] = "EQHXZ8M8AV" and identifier "cli"',googleMissing)
}
export function verifyGrokInstall(candidate){
  return verifiedProgram(candidate,grokDigest,
    'certificate leaf[subject.OU] = "5Y6N3AJ54S" and identifier "agent-host-'+grokVersion+'-macos-aarch64"',grokMissing)
}
function grokProgram(){ return verifyGrokInstall(grokPath) }

export const unverified='未通过独立客户端隔离检查，已阻止连接。'
const literal=p=>'(literal '+JSON.stringify(p)+')'
const sub=p=>'(subpath '+JSON.stringify(p)+')'
const googleSettings=JSON.stringify({useG1Credits:'off',sharedServer:'off',permissions:{deny:[
  'read_file(*)','write_file(*)','read_url(*)','execute_url(*)','command(*)','mcp(*)'
]}})+'\n'
function googleDirectory(account) {
  let dir=account.home
  for (const name of ['.gemini','antigravity-cli']) {
    dir=join(dir,name)
    if (!lstatSync(dir,{throwIfNoEntry:false})) mkdirSync(dir,{mode:0o700})
    const st=lstatSync(dir)
    check(st.isDirectory() && realpathSync(dir)===dir && owned(st),unverified)
  }
  const path=join(dir,'settings.json')
  if (!lstatSync(path,{throwIfNoEntry:false})) writeFileSync(path,googleSettings,{mode:0o600,flag:'wx'})
  const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
  try {
    const st=fstatSync(fd)
    check(st.isFile() && st.nlink===1 && owned(st) &&
      st.size===googleSettings.length && readFileSync(fd,'utf8')===googleSettings,unverified)
  } finally {closeSync(fd)}
  check(!lstatSync(join(dir,'daemon','cli-server.json'),{throwIfNoEntry:false}),unverified)
}
const codexArgs=[
  '--no-daemon', ...[
    'cli_auth_credentials_store="file"','mcp_oauth_credentials_store="file"','forced_login_method="chatgpt"',
    'features.daemon_auto_start=false','features.shell_tool=false','features.hooks=false',
    'features.multi_agent=false','features.multi_agent_v2=false','features.image_generation=false',
    'features.apps=false','features.plugins=false','features.remote_plugin=false','features.external_agent_memory_import=false',
    'features.memories=false','features.mcp_connection_sharing=false','features.js_repl=false',
    'check_for_update_on_startup=false','analytics.enabled=false','feedback.enabled=false','web_search="disabled"',
    'history.persistence="none"','approval_policy="never"','sandbox_mode="read-only"'
  ].flatMap(c=>['-c',c]),'app-server','--stdio'
]

// The unified Grok Build CLI has its own login flow. Do not use the editor
// shim, its auto-installer, a desktop daemon or any ambient PATH.
function grokArgs(action) {
  const common=['--no-auto-update','--storage-mode','local']
  if (action==='check') return [...common,'about','--json']
  if (action==='login') return [...common,'login','--oauth']
  // An empty --tools list may reset to defaults. Start with one known
  // tool then exclude it explicitly, as in the previous Grok adapter.
  return [...common,'--no-memory','--no-subagents','--disable-web-search','--no-plan',
    '--tools','read_file','--disallowed-tools','read_file',
    ...['Bash','Read','Grep','Edit','Write','WebFetch'].flatMap(t=>['--deny',t+'(*)']),
    '--append-system-prompt','Use text only. Never call tools or access files.',
    '--permission-mode','default','agent','--no-leader','stdio']
}

function rules(binary,profile,account,dirs,loopback,tls) {
  const parents=new Set(['/','/usr','/usr/bin','/usr/share','/private','/private/etc','/etc','/dev'])
  for (const path of [binary,profile.cwd,...dirs,...(profile.client==='grok'?[account.config]:[])])
    for(let p=dirname(path);p!==dirname(p);p=dirname(p)) parents.add(p)
  const roots=dirs.map(sub).join(' ')
  const system='(subpath "/usr/lib") (subpath "/System/Library")'
  return [
    '(version 1)','(deny default)','(import "dyld-support.sb")',
    '(deny mach-lookup)','(deny network*)','(deny process-fork)',
    '(allow process-exec '+literal(binary)+')',
    '(allow file-map-executable '+literal(binary)+' '+system+')',
    '(allow file-read* file-test-existence '+literal(binary)+' '+system+' (subpath "/usr/share")',
    ' (literal "/dev/null") (literal "/dev/random") (literal "/dev/urandom") (literal "/private/etc/localtime")',
    ' (literal "/private/etc/hosts") (literal "/private/etc/resolv.conf") (literal "/private/var/run/resolv.conf")',
    ' (literal "/private/etc/services") (literal "/private/etc/ssl/cert.pem"))',
    '(allow file-write-data (literal "/dev/null"))',
    '(allow file-read-metadata file-test-existence '+[...parents].map(literal).join(' ')+')',
    '(allow file-read* file-test-existence '+sub(profile.cwd)+')',
    '(allow file-read* file-test-existence file-write* '+roots+')',
    '(allow sysctl-read)','(allow process-info* (target self))','(allow signal (target self))',
    '(deny file-read* file-write* (subpath "/System/Library/Keychains") (subpath "/Library/Keychains"))',
    '(deny user-preference-read user-preference-write)',
    '(allow mach-lookup (global-name "com.apple.system.opendirectoryd.libinfo") (global-name "com.apple.dnssd.service"))',
    ...(loopback?[
      '(allow network-bind network-inbound (local tcp "localhost:*"))',
      ...(profile.client==='gemini'?['(allow network-outbound (remote tcp "localhost:*"))']:[])
    ]:[]),
    ...(tls?[
      // mDNSResponder is reached through /var/run. macOS checks metadata
      // on each parent before permitting the single service socket.
      '(allow file-read-metadata (literal "/var") (literal "/private/var") (literal "/private/var/run"))',
      '(allow file-read* (literal "/private/etc/ssl/openssl.cnf"))',
      '(allow network-outbound (remote tcp "*:443"))',
      '(allow mach-lookup (global-name "com.apple.trustd.agent") (global-name "com.apple.trustd"))',
      '(allow file-read* (literal "/System/Library/Keychains/SystemRootCertificates.keychain"))',
      '(allow network-outbound (literal "/private/var/run/mDNSResponder"))'
    ]:[]),
    ...(profile.client==='gemini'?[
      '(deny file-write* '+literal(join(account.home,'.gemini','antigravity-cli','settings.json'))+')',
      '(deny file-read* file-write* '+sub(join(account.home,'.gemini','antigravity-cli','daemon'))+')'
    ]:[]),
    ...(profile.client==='grok'?[
      '(deny file-read* file-write* '+['skills','plugins','hooks','mcp.json','AGENTS.md','GROK.md','leader.sock','leader.sock.daemon','commands','agents','rules','workflows','AGENTS.override.md']
        .map(name=>sub(join(profile.config,name))).join(' ')+')'
    ]:[]),
    ...(profile.client==='codex'?[
      '(allow ipc-posix-shm-read* (ipc-posix-name-prefix "apple.cfprefs."))',
      '(allow mach-lookup (global-name "com.apple.cfprefsd.daemon") (global-name "com.apple.cfprefsd.agent"))',
      // Deny ambient customization even inside a dedicated Next login.
      '(deny file-read* file-write* '+['config.toml','AGENTS.md','AGENTS.override.md','hooks.json','skills','plugins','memories'].map(name=>sub(join(account.config,name))).join(' ')+')'
    ]:[])
  ].join('\n')
}

// A separate, immutable app-server executable and native roots for each
// installation. All account material stays in the official program's own
// private store. Actors retain private work, temp, XDG and index directories.
export function hostSpec(account,profile,action,{offline=false}={}) {
  check(process.platform==='darwin' && process.arch==='arm64' || windows && !offline,unverified)
  verifyNativePair(account,profile)
  const client=profile.client
  const codex=client==='codex',grok=client==='grok'
  check((codex || grok || client==='gemini') && ['login','check','connect'].includes(action) &&
    (action==='connect' || account===profile),unverified)
  const binary=windows?win.binary(client):codex?managedCodex():grok?grokProgram():geminiProgram()
  const {env,cwd}=nativeInvocation(profile)
  if (codex) {
    env.CODEX_HOME=account.config
    // Use the system public CA bundle without exposing a user's keychain.
    if(!windows)env.CODEX_CA_CERTIFICATE='/private/etc/ssl/cert.pem'
  }
  else if (grok) {
    env.GROK_HOME=profile.config
    if (account!==profile)env.GROK_AUTH_PATH=join(account.config,'auth.json')
    Object.assign(env,{GROK_STORAGE_MODE:'local',GROK_DISABLE_API_KEY_AUTH:'1',
      GROK_DISABLE_AUTOUPDATER:'1',GROK_MEMORY:'0',GROK_TELEMETRY_ENABLED:'false',
      GROK_TELEMETRY_TRACE_UPLOAD:'false',GROK_EXTERNAL_OTEL:'false',GROK_AGENT_HOST_EXECUTE_WORKFLOWS:'0'})
    env.HOME=env.CFFIXED_USER_HOME=account.home
  }
  else { googleDirectory(account); env.HOME=env.CFFIXED_USER_HOME=account.home }
  const dirs=[grok ? profile.home : env.HOME,profile.tmp,profile.xdg,
    ...(codex?[account.config,profile.sqlite]:grok?[profile.config,profile.sqlite]:[])]
  const args=codex?codexArgs:grok?grokArgs(action):['--no-server',...(action==='connect'?
    ['acp','--disable-telemetry','--include-default-customizations=false','--sandbox','--log-file',join(profile.tmp,'acp.log')]:
    ['login',...(action==='check'?['--status']:[])])]
  if(windows)return win.nativeSpec(profile,env,cwd,args,action)
  const policy=rules(binary,profile,account,dirs,client==='gemini' || codex && action==='login',!offline)
  const spec={env,cwd,args:['-p',policy,binary,...args]}
  if (grok && account.zone==='live' && action==='connect' && account===profile)
    pointAtGrokHost(spec,grokRuntime(account))
  return spec
}
const instances=new WeakMap()
const launch=({args,cwd,env})=>spawn('/usr/bin/sandbox-exec',args,{cwd,env,stdio:['pipe','pipe','pipe']})
export function startExistingCodex(account,profile,{offline=false}={}) {
  check(!windows && account.zone==='live' && account.client==='codex',unverified)
  const spec=forExistingCodex(hostSpec(account,profile,'connect',{offline}),profile)
  const child=launch(spec)
  instances.set(child,{account,profile,binary:spec.args[2]})
  return child
}
export function startHost(account,profile,action,options) {
  if(windows){
    const {binary,env,cwd,args}=hostSpec(account,profile,action,options)
    const child=spawn(binary,args,{cwd,env,windowsHide:true,stdio:'pipe'})
    instances.set(child,{account,profile,binary})
    return child
  }
  check(account===profile || profile.client!=='grok',unverified)
  const {env,cwd,args}=hostSpec(account,profile,action,options)
  const child=launch({env,cwd,args})
  instances.set(child,{account,profile,binary:args[2]})
  return child
}

// Do not pre-bind the socket. The official client owns the supervisor,
// launches its host at session/new, and releases it when ACP closes.
export function startGrokActor(account,profile,signal,{offline=false}={}) {
  signal.throwIfAborted()
  check(account!==profile && profile.client==='grok',unverified)
  if(windows)return startHost(account,profile,'connect',{offline})
  const spec=hostSpec(account,profile,'connect',{offline})
  const ipc=grokIPC()
  try {
    const node=prepareGrok(account,profile,spec,ipc)
    signal.throwIfAborted()
    const child=launch(spec)
    instances.set(child,{account,profile,binary:spec.args[2],ipc,node})
    child.once('close',ipc.close)
    return child
  } catch(error) {ipc.close();throw error}
}

// Run only after the vendor handshake. Inspect the single process we
// spawned, never a desktop application's state or its session database.
export function confirmHost(child,account,profile) {
  const owner=instances.get(child)
  check(owner?.account===account && owner.profile===profile && child.pid>0 &&
    child.exitCode===null && !child.signalCode && !child.killed,unverified)
  verifyNativePair(account,profile)
  if(windows){
    check(child.spawnfile===owner.binary && owner.binary===win.binary(profile.client),unverified)
    return
  }
  owner.ipc?.verify(child,profile,owner.node)
  try {
    const lines=execFileSync('/usr/sbin/lsof',['-nP','-a','-p',String(child.pid),'-d','cwd,txt','-Ffn'],
      {encoding:'utf8',env:{LANG:'C'},timeout:5000,stdio:['ignore','pipe','ignore']}).split('\n')
    const cwd=profile.cwd
    check(lines.includes('p'+child.pid) && lines.includes('fcwd') && lines[lines.indexOf('fcwd')+1]==='n'+cwd &&
      realpathSync(cwd)===cwd && lines.includes('n'+owner.binary),unverified)
  } catch {throw new Error(unverified)}
}
