import {join} from 'node:path'
import {closeSync, fstatSync, ftruncateSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, writeFileSync, constants} from 'node:fs'
import {check,directory} from '../common.js'
import {managedCodex} from '../managed-codex.js'

// Execution workers have no provider, login, thread or shared configuration.
// Every worker owns fresh state and receives a fixed, minimal environment.
const roots=new WeakMap()
const message='工程检查的程序或独立目录已变化'
function privateDir(path) {
  const id=directory(path),st=lstatSync(path)
  check(st.uid===process.getuid() && !(st.mode&0o077),message)
  return id
}
function markedFile(path,expected) {
  const fd=openSync(path,constants.O_RDONLY|constants.O_NONBLOCK|constants.O_NOFOLLOW)
  try {
    const st=fstatSync(fd)
    check(st.isFile() && st.nlink===1 && st.uid===process.getuid() && !(st.mode&0o077) &&
      st.size===Buffer.byteLength(expected) && readFileSync(fd,'utf8')===expected,message)
    return st.dev+'/'+st.ino
  } finally {closeSync(fd)}
}
const baseConfig=[
  'cli_auth_credentials_store="ephemeral"', 'mcp_oauth_credentials_store="file"',
  'check_for_update_on_startup=false',
  'features.hooks=false','features.memories=false','features.apps=false',
  'history.persistence="none"', 'analytics.enabled=false',
  'feedback.enabled=false'
]
export function initWorker(engine) {
  const home=mkdtempSync(join(engine.base,'executor-'))
  const env={HOME:home,CFFIXED_USER_HOME:home,PATH:'/usr/bin:/bin',LANG:'en_US.UTF-8'}
  const dirs=[home]
  for (const [key,dir] of Object.entries({CODEX_HOME:'config',CODEX_SQLITE_HOME:'sqlite',TMPDIR:'tmp',
    XDG_CACHE_HOME:'cache',XDG_CONFIG_HOME:'xdg-config',XDG_DATA_HOME:'data',XDG_STATE_HOME:'state'})) {
    env[key]=join(home,dir)
    mkdirSync(env[key],{mode:0o700})
    dirs.push(env[key])
  }
  env.SQLITE_HOME=env.CODEX_SQLITE_HOME
  Object.assign(engine,{home,homeId:directory(home),config:env.CODEX_HOME,env:Object.freeze(env)})
  roots.set(engine,{env,dirs:dirs.map(path=>[path,privateDir(path)])})
  configureWorker(engine,[])
}
export function checkWorker(engine) {
  const root=roots.get(engine)
  check(root && engine.cli===managedCodex() && engine.env===root.env && engine.home===root.env.HOME &&
    engine.config===root.env.CODEX_HOME && directory(engine.base)===engine.baseId &&
    root.dirs.every(([dir,id])=>privateDir(dir)===id),message)
  for (const entry of [root.settings,root.rules]) {
    if (entry) check(markedFile(entry.path,entry.text)===entry.id,message)
  }
  if (root.rules) check(root.rules.path===engine.rules,message)
}

export function configureRules(engine,text) {
  checkWorker(engine)
  const path=join(engine.home,'exec.rules')
  writeFileSync(path,text,{mode:0o400,flag:'wx'})
  roots.get(engine).rules={path,text,id:markedFile(path,text)}
  engine.rules=path
}
export function configureWorker(engine,lines) {
  checkWorker(engine)
  const path=join(engine.config,'config.toml')
  const root=roots.get(engine)
  const fd=openSync(path,constants.O_WRONLY|constants.O_CREAT|constants.O_NONBLOCK|constants.O_NOFOLLOW,0o600)
  try {
    const stat=fstatSync(fd)
    check(stat.isFile() && stat.nlink===1 && stat.uid===process.getuid() && !(stat.mode&0o077) &&
      (!root.settings || root.settings.id===stat.dev+'/'+stat.ino),
      '执行器配置文件不独立')
    const config=[...baseConfig,'sqlite_home='+JSON.stringify(engine.env.SQLITE_HOME),
      'log_dir='+JSON.stringify(engine.env.XDG_STATE_HOME),...lines,''].join('\n')
    ftruncateSync(fd,0)
    writeFileSync(fd,config)
    const after=lstatSync(path)
    check(after.isFile() && stat.ino===after.ino && stat.dev===after.dev && after.nlink===1 &&
      after.size===Buffer.byteLength(config),'执行器配置发生变化')
    root.settings={path,text:config,id:markedFile(path,config)}
  } finally {closeSync(fd)}
}
