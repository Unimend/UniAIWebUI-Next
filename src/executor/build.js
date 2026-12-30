import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {dirname, join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {check, directory, file, sha} from '../common.js'
import {checkPaths, pathIn, readText, relativeName} from './files.js'
import {resourceReport} from './assets.js'

// The entire command is fixed, including the single test filename. In
// particular, discovery never runs in the project or the candidate tree.
export const buildArgs=Object.freeze([process.execPath,'--permission','--allow-fs-read=.',
  '--disable-proto=throw','--disallow-code-generation-from-strings','--experimental-vm-modules',
  '--test','--test-isolation=none','--test-reporter=tap','--','./build-runner.mjs'])

export function buildInput(dir,files,sources=[]) {
  check(files.length>0 && files.length<=64 && sources.length<=128,'构建材料数量不符')
  checkPaths(files.map(f=>f.name))
  let total=0
  const entries=files.map(({name,hash,bytes,kind})=>{
    if (kind==='dir') {
      check(Boolean(directory(pathIn(dir,name))) && bytes===0,'候选目录与构建清单不符')
      return {name,hash,bytes:0,text:null}
    }
    const current=readText(dir,name)
    check(current.hash===hash && Buffer.byteLength(current.text??'')===bytes,'候选内容与构建清单不符')
    total+=bytes
    check(total<=1024*1024,'构建材料超过单批限制')
    return {name,hash,bytes,text:current.text}
  })
  return {files:entries,sources:sources.map(({name,hash})=>({name:relativeName(name),hash}))}
}

export function receipt(stdout,body,count) {
  const records=Array.from(stdout.matchAll(/^(?:# )?UNIAI_BUILD_V1 ([A-Za-z0-9+/=]+)\r?$/gm))
  check(records.length===1 && /^# tests 2\r?$/m.test(stdout) && /^# pass 2\r?$/m.test(stdout),
    'node:test 未返回两项完整回执')
  const {hash,rows}=JSON.parse(Buffer.from(records[0][1],'base64').toString())
  check(hash===sha(body),'构建报告与输入版本不符')
  return validateRows(rows,count)
}

function validateRows(rows,count) {
  check(Array.isArray(rows) && rows.length===count,'构建检查没有返回完整清单')
  for (const row of rows) {
    check(row && [row.matched,row.unverified,row.missing].every(n=>Number.isSafeInteger(n) && n>=0) &&
      typeof row.modules==='boolean' && (row.missing?typeof row.example==='string' && row.example.length>0 &&
        row.example.length<=120:row.example===null),'资源检查没有返回明确结论')
  }
  return rows
}

export async function inspectBuild(engine,dir,files,signal,sources,runBuild) {
  signal?.throwIfAborted()
  check(typeof runBuild==='function','未提供隔离构建执行器')
  const {base,baseId,home,homeId}=engine
  const id=directory(dir)
  check(directory(base)===baseId && directory(home)===homeId && dirname(dir)===base &&
    /^review-[1-9]\d*$/.test(dir.slice(base.length+1)),'只能检查已冻结的审查目录')
  const body=JSON.stringify(buildInput(dir,files,sources))
  const data=[
    ['build-runner.mjs',file(fileURLToPath(new URL('./build-runner.mjs',import.meta.url)))],
    ['assets.mjs',file(fileURLToPath(new URL('./assets.js',import.meta.url)))],
    ['manifest.json',body]
  ]
  const work=mkdtempSync(join(home,'build-'))
  const workId=directory(work)
  try {
    for (const [name,contents] of data) {
      writeFileSync(join(work,name),contents,{flag:'wx',mode:0o400,flush:true})
    }
    const output=await runBuild(work,signal)
    signal?.throwIfAborted()
    check(directory(work)===workId && directory(dir)===id && directory(home)===homeId,'检查期间隔离目录已改变')
    for (const [name,contents] of data) {
      check(readFileSync(join(work,name),'utf8')===contents,'检查材料已改变')
    }
    return receipt(output,body,files.length)
  } finally {
    if (directory(home)===homeId && directory(work)===workId) rmSync(work,{recursive:true,force:true})
  }
}

// Keep one check per candidate for T05. Individual observations are included
// in the sealed revision, so the reviewer sees exactly what was verified.
export async function checkBundle(engine,dir,files,sources,checks,signal) {
  signal?.throwIfAborted()
  const native=typeof engine.checkBuild==='function'
  let rows
  if (native) rows=await engine.checkBuild(dir,files,signal,sources)
  else {
    const input=buildInput(dir,files,sources)
    rows=resourceReport(input.files,input.sources)
  }
  signal?.throwIfAborted()
  validateRows(rows,files.length)
  for (const [i,f] of files.entries()) {
    check(f.kind==='dir' ? Boolean(directory(pathIn(dir,f.name))) : readText(dir,f.name).hash===f.hash,'构建期间候选副本已改变')
    const row=rows[i],entry=checks[i]
    const items=[{kind:f.kind==='dir'?'mkdir':f.hash===null?'delete':'syntax',ok:entry.ok,detail:entry.detail}]
    items.push(native?{kind:'manifest',ok:true,detail:'node:test 已核对清单'}:
      {kind:'manifest',skipped:true,detail:'未启用隔离 node:test'})
    const detail=[]
    if (row.missing) detail.push('缺失 '+row.missing+' 项 · '+row.example)
    if (row.matched) detail.push('已核对 '+row.matched+' 项静态引用')
    if (row.unverified) detail.push(row.unverified+' 项引用未核对')
    if (f.hash!==null && /\.m?js$/i.test(f.name)) {
      detail.push(row.modules?'仅静态模块':'未核对模块引用')
    }
    if (detail.length) items.push({kind:'assets',
      ...(row.matched || row.missing || row.modules ? {ok:!row.missing} : {skipped:true}),detail:detail.join(' · '),
      matched:row.matched,missing:row.missing,unverified:row.unverified})
    entry.items=items
    entry.ok=entry.ok && !row.missing
    entry.detail=items.map(item=>item.detail).join(' · ')
  }
}
