// Grok 2.0.31 starts its signed host itself. The native profile paths are
// longer than macOS sockaddr_un. Keep only this launch's local socket and
// its lock in a fresh short directory, never a shared leader.
import {execFileSync} from 'node:child_process'
import {lstatSync,mkdtempSync,realpathSync,rmSync} from 'node:fs'
import {join} from 'node:path'
import {check} from '../common.js'

const unavailable='无法核实 Grok 专用后台或会话索引，已停止。不会连接个人客户端。'
function owned(path,type){
  const st=lstatSync(path,{bigint:true})
  check(st[type]() && st.uid===BigInt(process.getuid()) && realpathSync(path)===path &&
    (type==='isSocket' || !(st.mode&0o022n)) &&
    (type!=='isFile' || st.nlink===1n),unavailable)
  return [st.dev,st.ino,st.birthtimeNs].join('/')
}
const inspect=(command,args)=>execFileSync(command,args,{
  encoding:'utf8',timeout:5000,env:{LANG:'C'},stdio:['ignore','pipe','ignore']
}).trimEnd().split('\n')
function childOf(pid){
  const rows=inspect('/usr/bin/pgrep',['-P',String(pid)])
  check(rows.length===1 && /^[1-9]\d*$/.test(rows[0]),unavailable)
  return rows[0]
}
function opened(pid,cwd,binary){
  const files=inspect('/usr/sbin/lsof',['-nP','-a','-p',pid,'-Ffn'])
  check(files[0]==='p'+pid && files.includes('fcwd') && files[files.indexOf('fcwd')+1]==='n'+cwd &&
    files.includes('n'+binary),unavailable)
  return files
}

export function grokIPC(){
  const dir=mkdtempSync('/private/tmp/uniai-grok-')
  const identity=owned(dir,'isDirectory')
  check(!(lstatSync(dir).mode&0o077),unavailable)
  const leader=join(dir,'leader.sock'),socket=leader+'.daemon'
  let claimed,closed=false
  function close(){
    if(closed)return
    closed=true
    try {if(owned(dir,'isDirectory')===identity)rmSync(dir,{recursive:true,force:true})}catch{}
  }
  function verify(child,profile,node){
    try {
      check(!closed && child.pid && child.exitCode===null && !child.signalCode &&
        !child.killed && owned(dir,'isDirectory')===identity,unavailable)
      const root=join(profile.config,'agent-host'),cwd=join(root,'daemon-cwd')
      check(!lstatSync(join(profile.config,'auth.json'),{throwIfNoEntry:false}),unavailable)
      const db=join(root,'data.sqlite'),shm=db+'-shm'
      const launcher=childOf(child.pid),service=childOf(launcher)
      const locks=opened(launcher,profile.cwd,'/bin/bash')
      const files=opened(service,cwd,node)
      check(locks.includes('n'+socket+'.lock') && files.includes('n'+socket) &&
        files.includes('n'+db) && files.includes('n'+shm),unavailable)
      const key=[child.pid,launcher,service,owned(socket,'isSocket'),owned(root,'isDirectory'),
        owned(cwd,'isDirectory'),owned(db,'isFile'),owned(shm,'isFile')].join(':')
      check(!claimed || claimed===key,unavailable)
      claimed=key
    } catch { throw new Error(unavailable) }
  }
  return Object.freeze({dir,leader,socket,close,verify})
}
