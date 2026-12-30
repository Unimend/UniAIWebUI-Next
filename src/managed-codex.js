import {createHash} from 'node:crypto'
import {accessSync,closeSync,constants,fstatSync,lstatSync,openSync,readSync,realpathSync,readdirSync} from 'node:fs'
import {join} from 'node:path'
import {check,RUNTIME} from './common.js'

// Lock the complete signed CLI payload. No executable, provider directory,
// PATH, browser request, user account or environment variable can select it.
export const codexVersion='0.180.0-alpha.5.1'
export const codexTarget='darwin-arm64'
const leaf='MacOS/codex'
const lock=Object.freeze({
  [leaf]:'f1216cc853fff4bb8a82febef6aa2b6f5569741df1d35fd69c778127b9e1e268',
  'CodeResources':'cb7e561c890edc241ead3703c7ff1c62ca53484c82381893f9e495f3f6237b17',
  '_CodeSignature/CodeResources':'a768efff8337bb3aa892c1ae2527cca49ef878abdba59ad6674e685ab3c4a288',
  'Info.plist':'c40b0e6b87b94ef5a232ab8312678c5db2156428f57c3f3d6c32525373be7f59',
  'embedded.provisionprofile':'3e61e790c2b949afab19c726a6b6291adfe6518df678fd2eb28e88269a19ecac'
})
export const codexDigest=lock[leaf]
const canonical=join(RUNTIME,'codex',codexTarget,'CodexCLI.app')
const changed='UniAI-Runtime 中的 Codex 组件不完整或与锁定版本不符。请安装配套的运行组件，不会使用个人安装。'
const verified=new Map()
const statKey=s=>[s.dev,s.ino,s.mode,s.size,s.ctimeNs,s.mtimeNs,s.nlink].join('/')

function verifyFile(path,expected) {
  const st=lstatSync(path,{bigint:true})
  check(st.isFile() && st.nlink===1n && !(st.mode&0o022n) && st.size>0n && st.size<=320000000n,changed)
  const key=statKey(st)
  if (verified.get(path)===key) return
  const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
  try {
    const id=()=>statKey(fstatSync(fd,{bigint:true}))
    check(id()===key,changed)
    const hash=createHash('sha256'),buffer=Buffer.allocUnsafe(1024*1024)
    let bytes=0,n
    while ((n=readSync(fd,buffer))) {
      bytes+=n
      check(bytes<=Number(st.size),changed)
      hash.update(buffer.subarray(0,n))
    }
    check(bytes===Number(st.size) && id()===key &&
      statKey(lstatSync(path,{bigint:true}))===key && hash.digest('hex')===expected,changed)
    verified.set(path,key)
  } finally {closeSync(fd)}
}

// Inspection of an unpacked release is separate from executable selection.
// This function returns metadata only. managedCodex() never takes a path.
export function verifyPayload(bundle) {
  try {
    const contents=join(bundle,'Contents')
    check(realpathSync(contents)===contents,changed)
    const folder=(path,allowed)=>{
      const stat=lstatSync(path)
      check(stat.isDirectory() && !(stat.mode&0o022) &&
        JSON.stringify(readdirSync(path).sort())===JSON.stringify(allowed.sort()),changed)
    }
    folder(bundle,['Contents'])
    folder(contents,['CodeResources','Info.plist','embedded.provisionprofile','_CodeSignature','MacOS'])
    folder(join(contents,'MacOS'),['codex'])
    folder(join(contents,'_CodeSignature'),['CodeResources'])
    for (const [file,hash] of Object.entries(lock)) verifyFile(join(contents,file),hash)
    accessSync(join(contents,leaf),constants.X_OK)
    return {target:codexTarget,version:codexVersion,sha256:codexDigest,files:Object.keys(lock).length}
  } catch {throw new Error(changed)}
}
export function managedCodex() {
  check(process.platform+'-'+process.arch===codexTarget,'当前封装仅支持 Apple 芯片的 Mac。')
  verifyPayload(canonical)
  return join(canonical,'Contents',leaf)
}
