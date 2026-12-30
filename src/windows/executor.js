import {spawnSync} from 'node:child_process'
import {sep} from 'node:path'
import {check,directory} from '../common.js'
import {pathIn,readText,storeCopy,storeDir} from '../executor/files.js'

// No package scripts, PATH lookups or project code execution. All candidate
// changes still pass through the shared revision and publication protocol.
export class WindowsExecutor {
  constructor(base){this.base=base;this.id=directory(base)}
  validate(dir){
    check(dir.startsWith(this.base+sep) && directory(this.base)===this.id,'副本目录不符')
    directory(dir)
  }
  materialize(dir,name,text){
    this.validate(dir)
    storeCopy(dir,name,text)
    check(this.readCandidate(dir,name)===text,'候选副本回读失败')
  }
  materializeDir(dir,name){
    this.validate(dir)
    storeDir(dir,name)
  }
  materializeDelete(dir,name){
    this.validate(dir)
    check(readText(dir,name).text===null,'删除副本出现了目标文件')
  }
  readCandidate(dir,name){
    this.validate(dir)
    const {text}=readText(dir,name)
    check(text!==null,'缺少候选文件')
    return text
  }
  readRevision(dir,files,signal){
    this.validate(dir)
    return new Map(files.map(f=>{
      signal?.throwIfAborted()
      if(f.kind==='dir'){
        directory(pathIn(dir,f.name))
        return [f.name,null]
      }
      return [f.name,readText(dir,f.name).text]
    }))
  }
  checkSyntax(dir,name,signal){
    signal?.throwIfAborted()
    const content=this.readCandidate(dir,name)
    const invalid=message=>{throw Object.assign(new Error(message),{invalidContent:true})}
    if(/\.json$/i.test(name)){
      try{JSON.parse(content.replace(/^\uFEFF/,''))}catch(e){invalid(e.message)}
      return 'JSON 格式'
    }
    if(/\.[cm]?js$/i.test(name)){
      const type=/\.cjs$/i.test(name)?'commonjs':'module'
      const r=spawnSync(process.execPath,['--permission','--check','--input-type='+type],{
        windowsHide:true,timeout:5000,cwd:dir,input:content,encoding:'utf8',
        env:{SystemRoot:process.env.SystemRoot},maxBuffer:512*1024
      })
      check(!r.error && r.status!==null,'JavaScript 语法检查未能启动')
      if(r.status && /SyntaxError/.test(r.stderr))invalid(r.stderr.slice(0,500))
      check(!r.status,'JavaScript 检查器异常')
      return 'JavaScript 语法 · 不执行脚本'
    }
    if(/\.html?$/i.test(name)){
      if(!/<[a-z][\w-]*(?:\s[^<>]*|\/?)>/i.test(content))invalid('未找到 HTML 元素')
      return 'HTML 标记初检 · 未运行页面'
    }
    return '文本回读'
  }
}

// A bounded, single-hunk comparison. Preserve CRLF and report missing
// trailing newlines so the displayed changes match the materialized bytes.
export function portableDiff(name,before,after){
  const lines=s=>(s||'').match(/[^\n]*\n|[^\n]+$/g)||[]
  const a=lines(before),b=lines(after)
  let start=0,tail=0
  while(start<Math.min(a.length,b.length)&&a[start]===b[start])start++
  while(tail<Math.min(a.length,b.length)-start && a[a.length-tail-1]===b[b.length-tail-1])tail++
  if(start===a.length && start===b.length)return before===null?'新建空文件':'删除空文件'
  const first=Math.max(0,start-3),rest=Math.max(0,tail-3)
  const range=v=>(v.length-rest===first?first:first+1)+','+(v.length-first-rest)
  const section=(rows,prefix)=>rows.map(l=>prefix+l+(l.endsWith('\n')?'':'\n\\ No newline at end of file\n')).join('')
  return '--- '+(before===null?'/dev/null':'a/'+name)+'\n+++ '+(after===null?'/dev/null':'b/'+name)+'\n'+
    '@@ -'+range(a)+' +'+range(b)+' @@\n'+section(a.slice(first,start),' ')+section(a.slice(start,a.length-tail),'-')+
    section(b.slice(start,b.length-tail),'+')+section(a.slice(a.length-tail,a.length-rest),' ')
}
