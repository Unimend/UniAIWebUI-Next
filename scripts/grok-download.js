// Download the pinned macOS archive in independent ranges, as in xAI's
// unified installer. A proxy may return the full file for the first range.
// No shell script is run, and the result is verified before installation.
import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {createReadStream,createWriteStream,lstatSync,chmodSync} from 'node:fs'
import {join} from 'node:path'
import {pipeline} from 'node:stream/promises'
import {createGunzip} from 'node:zlib'
import {check} from '../src/common.js'
import {grokVersion,verifyGrokInstall} from '../src/providers/native-host.js'

const url='https://x.ai/cli/unified/agent-host-'+grokVersion+'-macos-aarch64.gz'
const bytes=359693392,compressed=193405908
const step=Math.ceil(compressed/8)
const curl=promisify(execFile)

async function range(temp,i){
  const start=i*step,end=Math.min(compressed,(i+1)*step)-1
  const dest=join(temp,'part'+i)
  const cap=i===0?compressed:end-start+1
  await curl('/usr/bin/curl',['-q','-fsSL','--proto','=https','--proto-redir','=https',
    '--max-time','900','--connect-timeout','30','--retry','2','--max-filesize',String(cap),
    '--range',start+'-'+end,url,'-o',dest],{env:{LANG:'C'},cwd:temp})
  const st=lstatSync(dest)
  check(st.isFile()&&st.nlink===1&&(st.size===end-start+1||i===0&&st.size===compressed),
    'Grok 分段文件长度不符，请检查网络后重试')
  return {dest,full:st.size===compressed}
}

export async function downloadGrok(temp){
  const first=await range(temp,0)
  const paths=[first.dest]
  if(!first.full)for(let i=1;i<8;i+=3){
    const pending=Array.from({length:Math.min(3,8-i)},(_,n)=>range(temp,i+n))
    // The caller can safely dispose of its scratch directory on failure
    // only after every curl in the current group has stopped writing.
    const results=await Promise.allSettled(pending)
    for(const r of results){
      if(r.status==='rejected')throw r.reason
      paths.push(r.value.dest)
    }
    console.log('已收到 '+paths.length+'/8 段')
  }
  return paths
}

export async function extractGrok(paths,candidate){
  async function* input(){
    for(const path of paths)yield* createReadStream(path)
  }
  await pipeline(input(),createGunzip(),async function*(source){
    let total=0
    for await (const chunk of source){
      total+=chunk.length
      check(total<=bytes,'官方程序大小不符')
      yield chunk
    }
    check(total===bytes,'官方程序下载不完整')
  },createWriteStream(candidate,{flags:'wx',mode:0o600}))
  chmodSync(candidate,0o700)
  verifyGrokInstall(candidate)
}
