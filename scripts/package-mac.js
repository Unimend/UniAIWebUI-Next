import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {
  chmodSync,constants,copyFileSync,createReadStream,lstatSync,mkdirSync,mkdtempSync,readFileSync,
  readdirSync,realpathSync,rmSync,utimesSync,writeFileSync
} from 'node:fs'
import {join,dirname} from 'node:path'
import {ROOT,RUNTIME,directory} from '../src/common.js'
import {managedCodex} from '../src/managed-codex.js'
import {binary,top,component,files,generated,manifest,member,runtimeFiles} from './mac-payload.js'

process.umask(0o077)
const base=mkdtempSync('/private/tmp/uniai-pack-')
const env={HOME:join(base,'home'),TMPDIR:join(base,'tmp'),LANG:'en_US.UTF-8',PATH:'/usr/bin:/bin',TZ:'UTC',
  COPYFILE_DISABLE:'1'}
env.CFFIXED_USER_HOME=env.HOME
const run=(program,args,cwd)=>execFileSync(program,args,{cwd,env,encoding:'utf8',timeout:100000,
  stdio:['ignore','pipe','inherit']}).trim()
async function digest(path) {
  const hash=createHash('sha256')
  for await (const bytes of createReadStream(path,{flags:constants.O_RDONLY|constants.O_NOFOLLOW})) hash.update(bytes)
  return hash.digest('hex')
}
function ordinary(path) {
  const st=lstatSync(path)
  assert.ok(st.isFile() && st.nlink===1 && realpathSync(path)===path,'发布清单中存在链接或异常文件')
  return st
}
function signature(path) {
  const result=JSON.parse(run(process.execPath,['src/verify-bundle.js'],path))
  assert.ok(result.verified && result.files===5)
  return result
}
const tree=join(base,'stage'),unpacked=join(base,'expanded')
async function assemble(scope,source,list) {
  const app=scope===top
  const zip=join(base,scope+'.zip')
  assert.equal(new Set(list).size,list.length)
  const paths=list.map(name=>member(name,scope))
  for (const name of list) {
    const path=join(tree,member(name,scope))
    mkdirSync(dirname(path),{recursive:true,mode:0o700})
    const from=join(source,!app || files.includes(name)?name:'package.json')
    const {mtime}=ordinary(from)
    if (!app || files.includes(name)) copyFileSync(from,path,constants.COPYFILE_EXCL)
    else writeFileSync(path,generated[name],{flag:'wx'})
    chmodSync(path,name==='Start.command'||name===binary?0o700:0o600)
    utimesSync(path,mtime,mtime)
  }
  if (app) run('/bin/zsh',['-fn','Start.command'],join(tree,top))
  run('/usr/bin/zip',['-q','-X','-6',zip,...paths],tree)
  assert.deepEqual(run('/usr/bin/unzip',['-Z1',zip],tree).split('\n'),paths)
  run('/usr/bin/unzip',['-q',zip,'-d',unpacked],base)
  const root=join(unpacked,scope)
  const payload=readdirSync(root,{recursive:true}).filter(name=>!lstatSync(join(root,name)).isDirectory()).sort()
  assert.deepEqual(payload,list)
  for (const name of payload) {
    const path=join(root,name)
    ordinary(path)
    assert.equal(await digest(path),await digest(join(tree,member(name,scope))))
  }
  return {zip,root,scope,files:list.length}
}
async function save({scope,zip,files},dist) {
  const id=await digest(zip)
  const name=scope+'-darwin-arm64-'+id.slice(0,12)+'.zip'
  if (!lstatSync(dist,{throwIfNoEntry:false})) mkdirSync(dist,{mode:0o700})
  directory(dist)
  assert.ok(!(lstatSync(dist).mode&0o077))
  const result=join(dist,name)
  if (!lstatSync(result,{throwIfNoEntry:false})) copyFileSync(zip,result,constants.COPYFILE_EXCL)
  const st=ordinary(result)
  assert.equal(await digest(result),id)
  const line=id+'  '+name+'\n'
  if (!lstatSync(result+'.sha256',{throwIfNoEntry:false})) writeFileSync(result+'.sha256',line,{flag:'wx',mode:0o600})
  ordinary(result+'.sha256')
  assert.equal(readFileSync(result+'.sha256','utf8'),line)
  return {path:result,bytes:st.size,files,sha256:id}
}

try {
  for (const path of [env.HOME,env.TMPDIR,tree,unpacked]) mkdirSync(path,{mode:0o700})
  const app=await assemble(top,ROOT,manifest)
  const lean=JSON.parse(run(process.execPath,['--input-type=module','-e',
    "import {executorStatus} from './src/executor/codex.js';import './src/desk/runtime.js';console.log(JSON.stringify(executorStatus()))"],app.root))
  assert.equal(lean.available,false)
  if (process.argv.length===3 && process.argv[2]==='--app-only') {
    console.log(JSON.stringify({app:await save(app,join(ROOT,'dist'))}))
  } else {
    assert.equal(process.argv.length,2)
    const verified=signature(ROOT)
    assert.equal(join(RUNTIME,binary),managedCodex())
    const runtime=await assemble(component,RUNTIME,runtimeFiles)
    assert.deepEqual(signature(app.root),verified)
    console.log('两个独立清单、还原内容与签名均已核对，正在验证空白工作台。')
    const smoke=JSON.parse(run(process.execPath,[join(ROOT,'test/desk/unpacked-worker.mjs')],app.root))
    console.log(JSON.stringify({app:await save(app,join(ROOT,'dist')),runtime:await save(runtime,join(RUNTIME,'releases')),smoke}))
  }
} finally {
  rmSync(base,{recursive:true,force:true})
}
