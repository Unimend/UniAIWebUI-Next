// Opt-in only. The signed app-server performs its own account lookup.
// UniAI never opens, parses, copies or returns the native login file.
import {homedir} from 'node:os'
import {join,dirname} from 'node:path'
import {lstatSync,realpathSync} from 'node:fs'
import {check} from '../common.js'

const quoted=JSON.stringify
export const codexHome=()=>join(homedir(),'.codex')
export const expired='Codex 临时线程已结束，请按本机记录重新交接。'
const unavailable='无法核对本机 Codex 的 ChatGPT 登录。请在原客户端确认账号或使用独立登录。'

export function forExistingCodex(spec,profile) {
  const {env,args}=spec
  check(profile.zone==='live' && profile.client==='codex' &&
    args.at(-2)==='app-server' && args.at(-1)==='--stdio',unavailable)
  const home=codexHome()
  const st=lstatSync(home,{throwIfNoEntry:false})
  check(st?.isDirectory() && st.uid===process.getuid() && realpathSync(home)===home,unavailable)
  env.CODEX_HOME=home
  // This pinned app-server opens its non-secret installation UUID in
  // read/write mode and holds a lock. No other desktop file is writable.
  const installPath=join(home,'installation_id')
  const id=lstatSync(installPath,{throwIfNoEntry:false})
  check(id?.isFile() && id.uid===process.getuid() && id.nlink===1 && !(id.mode&0o022) &&
    realpathSync(installPath)===installPath,unavailable)
  const install=quoted(installPath)
  const bootstrap=['auth.json','installation_id'].map(name=>'(literal '+quoted(join(home,name))+')').join(' ')
  const config=[
    'sqlite_home='+quoted(profile.sqlite),
    'model_provider="openai"','project_doc_max_bytes=0','notify=[]',
    'features.shell_snapshot=false','features.skip_host_skill_discovery=true',
    'features.unified_exec=false','features.memories=false'
  ]
  args.splice(-2,0,...config.flatMap(value=>['-c',value]))
  args.push('--forced-login-method','chatgpt','--log-dir',profile.tmp)
  // The parent directory is not enumerable. No access to rollouts, personal
  // SQLite, customization, plugins or personal helpers is granted.
  const parents=[]
  for(let part=home;part!==dirname(part);part=dirname(part))parents.push('(literal '+quoted(part)+')')
  args[1]+='\n'+[
    '(allow file-read-metadata file-test-existence '+parents.join(' ')+')',
    '(allow file-read* file-test-existence (require-all (process-path '+quoted(args[2])+') (require-any '+bootstrap+')))',
    '(allow file-write-data file-write-mode (require-all (process-path '+quoted(args[2])+') (literal '+install+')))',
    '(deny file-write* (require-all (subpath '+quoted(home)+') (require-not (literal '+install+'))))',
    '(deny file-read* file-test-existence (with errno ENOENT) (require-all (subpath '+quoted(home)+') (require-not (literal '+quoted(home)+')) (require-not (require-any '+bootstrap+'))))'
  ].join('\n')
  return spec
}

export function verifyExistingConfig(result,profile) {
  const config=result?.config
  check(config?.model_provider==='openai' && config.sqlite_home===profile.sqlite && config.features?.plugins===false &&
    !Object.values(config.mcp_servers??{}).some(server=>server?.enabled!==false),unavailable)
}

// A stored Next receipt proves past ownership, not a live in-memory
// thread. A newly launched app-server can never adopt these IDs.
export class TemporaryThreads {
  #open=new Map()
  add(session){
    check(session.temporary && session.id && !this.#open.has(session.id),expired)
    const id=session.id
    this.#open.set(id,session)
    session.child.once('close',()=>{
      if(this.#open.get(id)===session)this.#open.delete(id)
    })
  }
  has(id){
    const session=this.#open.get(id)
    return !!session && !session.retiring && !session.closed && !session.error &&
      !session.child.killed && session.child.exitCode==null && !session.child.signalCode
  }
}
export function reuseFailure(error) {
  if(/workspace routing discovery/i.test(error?.message??''))
    return 'Codex 无法核对 ChatGPT 工作区，请检查网络后再试。未发送消息。'
  return unavailable
}
