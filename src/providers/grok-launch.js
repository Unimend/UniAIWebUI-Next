// The 2.0.31 command starts a fixed shell supervisor and the bundled host
// at session/new. No project path, shell command, flag or environment value
// comes from the prompt. Supervisor and Node have different Seatbelt rules.
import {join,dirname} from 'node:path'
import {check} from '../common.js'
import {verifyNativePair} from './native-isolation.js'
import {grokRuntime,grokHost,grokLauncherHome} from './grok-runtime.js'

const file=p=>'(literal '+JSON.stringify(p)+')'
const tree=p=>'(subpath '+JSON.stringify(p)+')'
const program=p=>'(process-path '+JSON.stringify(p)+')'
const sh='/bin/sh',bash='/bin/bash'
const launcher='(require-any '+program(sh)+' '+program(bash)+')'

// Read-only, verified program files. A role can never update this tree.
export function pointAtGrokHost({env,args},{root,node,entry,addons}) {
  const addon=join(root,'grok-host-server.node')
  check(addons.includes(addon),'Grok 后台扩展不完整')
  if(root===grokHost) {
    env.HOME=env.CFFIXED_USER_HOME=grokLauncherHome
    args[1]+='\n(allow file-read-metadata file-test-existence '+[grokLauncherHome,join(grokLauncherHome,'.grok')].map(file).join(' ')+')'
  }
  Object.assign(env,{GROK_AGENT_HOST_BUNDLE:entry,GROK_AGENT_HOST_NODE:node,GROK_AGENT_HOST_HOOK_SERVICE_ADDON:addon})
  args[1]+='\n'+[
    '(allow file-read* file-test-existence '+tree(root)+')',
    '(allow file-read-metadata file-test-existence '+file(dirname(root))+')',
    '(deny file-write* '+tree(root)+')'
  ].join('\n')
}

export function prepareGrok(account,profile,base,ipc) {
  verifyNativePair(account,profile)
  check(account!==profile && profile.client==='grok','需要独立 Grok 角色')
  const runtime=grokRuntime(account)
  const {node,addons}=runtime
  pointAtGrokHost(base,runtime)
  const {args,env}=base
  const grok=args[2],auth=join(account.config,'auth.json')
  Object.assign(env,{GROK_AGENT_HOST_SOCKET:ipc.socket,PATH:'/var/empty'})
  args.splice(3,0,'--leader-socket',ipc.leader)
  args[1]+='\n'+[
    '(allow file-read* file-test-existence file-write* '+tree(ipc.dir)+')',
    '(allow file-read-metadata file-test-existence '+[account.home,dirname(runtime.root),
      dirname(dirname(runtime.root)),account.config].map(file).join(' ')+')',
    // Only the verified CLI may use the Next login. No role receives a
    // copied credential, a writable auth file or an account history.
    '(allow file-read* file-test-existence (require-all '+program(grok)+' '+file(auth)+'))',
    '(allow file-read* file-map-executable '+[sh,bash,node,...addons].map(file).join(' ')+')',
    '(allow network-bind network-inbound network-outbound '+file(ipc.socket)+')',
    // Only the fixed chain sandbox-exec -> Grok -> sh -> bash -> signed
    // Node may start. Grok also tests execute permission on Node itself.
    '(allow process-fork '+program(grok)+' '+program(bash)+')',
    '(deny process-fork (with errno EACCES) '+program(node)+')',
    '(deny process-exec (with errno EACCES))',
    '(allow process-exec (require-all '+file(grok)+' '+program('/usr/bin/sandbox-exec')+'))',
    '(allow process-exec (require-all '+file(sh)+' '+program(grok)+'))',
    '(allow process-exec (require-all '+file(bash)+' '+program(sh)+'))',
    '(allow process-exec (require-all '+file(node)+' (require-any '+launcher+' '+program(grok)+')))',
    // The startup supervisor needs directory traversal for getcwd and
    // the fixed node executable. It cannot read messages, write files or
    // use the network. The actual host cannot start any further process.
    '(deny network* '+launcher+')',
    '(deny file-read* file-write* (require-all '+launcher+' (require-any '+tree(account.home)+' '+
      tree(account.config)+' '+tree(profile.root)+' '+tree(ipc.dir)+')))',
    '(allow file-read* file-test-existence (require-all '+launcher+' '+file(node)+'))',
    '(allow file-read-metadata file-test-existence (require-all '+launcher+' '+tree(profile.root)+'))',
    '(allow file-read* (require-all '+launcher+' (vnode-type DIRECTORY) '+tree(profile.root)+'))',
    '(allow file-read* (literal "/private/var/select/sh"))'
  ].join('\n')
  return node
}
