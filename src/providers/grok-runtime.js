// The signed unified Grok CLI unpacks this bundle itself during its first
// initialize. No code or secrets come from a desktop install. Pin the
// vendor manifest and check the complete extracted tree before executing it.
import {createHash} from 'node:crypto'
import {execFileSync} from 'node:child_process'
import {closeSync,constants,fstatSync,lstatSync,openSync,readdirSync,readFileSync,
  readSync,realpathSync} from 'node:fs'
import {join} from 'node:path'
import {check,sha,RUNTIME} from '../common.js'
import {nativeInvocation} from './native-isolation.js'

export const grokVersion='2.0.31'
export const build='74a33910499885a4a4f4cc61a51a9c525be1cf18bf62b0626b84cffd78925383'
export const grokDirectory=join(RUNTIME,'grok',grokVersion)
// The CLI locates its own distribution via HOME even with explicit
// bundle overrides. GROK_HOME still selects each private account/role.
export const grokLauncherHome=join(grokDirectory,'host')
export const grokHost=join(grokLauncherHome,'.grok','runtime',build)
const manifestHash='a49b85026ddf3cfa59ba9cae01ca1d1a6f8625bd600a18b7cd8786000040a177'
const invalid='Grok 官方后台组件不完整或版本已变化，未连接。'
const verified=new Map()
const signature=st=>[st.dev,st.ino,st.size,st.ctimeNs,st.mtimeNs,st.nlink,st.mode,st.uid].join('/')

function verifyFile(path,hash,buf){
  const st=lstatSync(path,{bigint:true})
  check(st.isFile() && st.nlink===1n && st.size<160000000n && st.uid===BigInt(process.getuid()) &&
    !(st.mode&0o022n) && realpathSync(path)===path,invalid)
  const key=signature(st)+'/'+hash
  if(verified.get(path)===key)return
  const fd=openSync(path,constants.O_RDONLY|constants.O_NONBLOCK|constants.O_NOFOLLOW)
  try {
    const expected=signature(st)
    check(signature(fstatSync(fd,{bigint:true}))===expected,invalid)
    const digest=createHash('sha256')
    let n=0,bytes=0
    while((n=readSync(fd,buf))){
      bytes+=n
      check(bytes<=Number(st.size),invalid)
      digest.update(buf.subarray(0,n))
    }
    check(bytes===Number(st.size) && digest.digest('hex')===hash &&
      signature(fstatSync(fd,{bigint:true}))===expected && signature(lstatSync(path,{bigint:true}))===expected,invalid)
    if(verified.size>3000)verified.clear()
    verified.set(path,key)
  } finally {closeSync(fd)}
}

export function grokRuntime(account){
  nativeInvocation(account)
  check(account.client==='grok',invalid)
  return verifyHostTree(account.zone==='live'?grokHost:join(account.home,'.grok','runtime',build))
}

// The installer and migration validate an unpacked tree before moving it.
// Only grokRuntime() can select a host for launching in a desktop session.
export function verifyHostTree(root) {
  try {
    const st=lstatSync(root)
    check(realpathSync(root)===root && st.isDirectory() && st.uid===process.getuid() && !(st.mode&0o022),invalid)
    const list=join(root,'SHA256SUMS')
    const buf=Buffer.allocUnsafe(1024*1024)
    verifyFile(list,manifestHash,buf)
    const manifest=readFileSync(list,'utf8')
    check(sha(manifest)===manifestHash,invalid)
    const files=new Map(manifest.trimEnd().split('\n').map(line=>[line.slice(68),line.slice(0,64)]))
    check(files.size===621,invalid)
    const pending=new Set([...files.keys(),'SHA256SUMS','.unpacked'])
    const addons=[]
    const visit=dir=>{
      for (const d of readdirSync(join(root,dir),{withFileTypes:true})){
        const rel=join(dir,d.name)
        const path=join(root,rel)
        if(d.isDirectory()){
          const st=lstatSync(path)
          check(st.isDirectory() && st.uid===process.getuid() && !(st.mode&0o022) && realpathSync(path)===path,invalid)
          visit(rel)
          continue
        }
        check(d.isFile() && pending.delete(rel),invalid)
        if(files.has(rel))verifyFile(path,files.get(rel),buf)
        if(rel.endsWith('.node'))addons.push(path)
      }
    }
    visit('')
    check(!pending.size,invalid)
    const node=join(root,'node/bin/node')
    execFileSync('/usr/bin/codesign',['--verify','--strict',
      '-R=anchor apple generic and certificate leaf[subject.OU] = "HX7739G8FX" and identifier "node"',node],
      {stdio:'ignore',env:{LANG:'C'},timeout:12000})
    return {root,node,addons,entry:join(root,'host-dist/bin/xai-grok-agent-host.cjs')}
  } catch {throw new Error(invalid)}
}
