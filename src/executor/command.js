import { spawn } from 'node:child_process'
import { configureWorker } from './codex-home.js'
import { dirname, join } from 'node:path'
import { check, directory, sha } from '../common.js'
import { Peer } from '../providers/peer.js'
import { folded, pathIn, readText, relativeName } from './files.js'
import { buildArgs } from './build.js'

// No user profile, native thread, model turn, shell or IPC forwarding route.
// For command/exec the child invocation is confined by its permission profile.
// The host filesystem RPCs require confining the App Server itself.
async function withServer(engine,config,args,signal,run) {
  const {cli,home,env}=engine
  signal?.throwIfAborted()
  directory(home)
  check(env.HOME===home && env.CODEX_HOME===join(home,'config'), '工程执行目录不独立')
  directory(env.CODEX_HOME)
  configureWorker(engine,config)
  const child=spawn(cli,args,{cwd:home,env})
  const exited=new Promise(resolve=>child.once('close',resolve))
  const peer=new Peer(child,'codex')
  try {
    await peer.rpc('initialize',{
      clientInfo:{name:'uniai_checks',version:'1.0.0'},
      capabilities:{experimentalApi:true}
    },12000,signal)
    peer.send({method:'initialized'})
    return await run((method,params)=>peer.rpc(method,params,18000,signal))
  } finally {
    peer.close()
    const cleanup=setTimeout(()=>child.kill('SIGKILL'),2500)
    try { await exited } finally { clearTimeout(cleanup) }
  }
}

// Do not depend on a platform's default readable locations (including
// temporary folders). Keep each check bound to its own material directory.
function reviewCommand(engine,cwd,argv) {
  const denied='Permission denied · 仅允许检查本轮独立副本内的文件'
  check(directory(engine.base)===engine.baseId && cwd.startsWith(engine.base+'/'),denied)
  if (argv===buildArgs) return
  const name=argv.at(-1)
  const allowed=[['/bin/cat','--'],[process.execPath,'--check','--'],
    ['/usr/bin/xmllint','--html','--nonet','--xpath','boolean(//body | //head)']]
  check(allowed.some(cmd=>argv.length===cmd.length+1 && cmd.every((arg,i)=>arg===argv[i])) &&
    typeof name==='string' && name.startsWith('./'),denied)
  const target=relativeName(name.slice(2))
  check(readText(cwd,target).text!==null,'检查文件不存在')
}
export async function checkedCommand(engine,cwd,argv,signal) {
  directory(cwd)
  reviewCommand(engine,cwd,argv)
  const roots=[cwd]
  if (argv[0]===process.execPath) roots.push(process.execPath,'/System/Library/OpenSSL')
  const config = [
    'default_permissions = "check"',
    'features.multi_agent=false',
    '[permissions.check.filesystem]', '":minimal" = "read"',
    ...roots.map(path=>JSON.stringify(path)+' = "read"'),
    '[permissions.check.network]', 'enabled = false',''
  ]
  const result=await withServer(engine,config,['app-server','--stdio'],signal,
    rpc=>rpc('command/exec',{command:argv,cwd,permissionProfile:'check',timeoutMs:12000,outputBytesCap:512*1024}))
  check(Number.isInteger(result?.exitCode) && typeof result.stdout==='string' && typeof result.stderr==='string',
    'Codex 未返回完整命令结果')
  if (result.exitCode!==0) {
    const invalidContent=argv[0]===process.execPath && /SyntaxError:/.test(result.stderr) ||
      argv[0]==='/usr/bin/xmllint' && /parser error|document is empty/i.test(result.stderr)
    const diagnostic=result.stderr.trim().slice(0,500) || 'Codex 命令异常退出 · '+result.exitCode
    throw Object.assign(new Error(diagnostic),{invalidContent})
  }
  return result.stdout
}

export async function readRevision(engine,dir,files,signal) {
  const {base,baseId,home,homeId,cli}=engine
  const id=directory(dir)
  check(directory(base)===baseId && directory(home)===homeId && dirname(dir)===base &&
    /^review-[1-9]\d*$/.test(dir.slice(base.length+1)), '只能读取隔离审查副本')
  const config=[
    'features.multi_agent=false',
    '[permissions.review.filesystem]', '":minimal" = "read"',
    JSON.stringify(cli)+' = "read"',JSON.stringify(home)+' = "write"',JSON.stringify(dir)+' = "read"',
    '[permissions.review.network]', 'enabled = false',''
  ]
  const args=['sandbox','-P','review','--',cli,'app-server','--stdio']
  return withServer(engine,config,args,signal,async rpc=>{
    const result=new Map(),directories=new Map()
    for (const file of files) {
      const path=pathIn(dir,file.name)
      const before=readText(dir,file.name)
      check(before.hash===file.hash,'待审文件已改变')
      if (file.hash===null) {
        result.set(file.name,null)
        continue
      }
      const parent=dirname(path)
      if (!directories.has(parent)) directories.set(parent,(await rpc('fs/readDirectory',{path:parent})).entries)
      check(directories.get(parent).some(e=>e.isFile && folded(join(parent,e.fileName))===folded(path)),
        '审查目录不包含指定文件')
      const meta=await rpc('fs/getMetadata',{path})
      check(meta.isFile && !meta.isDirectory && !meta.isSymlink &&
        (meta.sizeBytes==null || meta.sizeBytes===file.bytes),'待审文件元数据不符')
      const data=Buffer.from((await rpc('fs/readFile',{path})).dataBase64,'base64')
      const after=readText(dir,file.name)
      check(directory(dir)===id && data.length===file.bytes && sha(data)===file.hash &&
        before.identity===after.identity && after.hash===file.hash, '审查材料与冻结版本不一致')
      result.set(file.name,data.toString('utf8'))
    }
    return result
  })
}
