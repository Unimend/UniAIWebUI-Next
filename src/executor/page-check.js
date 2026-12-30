import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {mkdtempSync,existsSync,realpathSync,rmSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {ROOT,check,file,sha} from '../common.js'

const exec=promisify(execFile)
let compiled
const source=join(ROOT,'src/executor/page-check.swift')
const env={PATH:'/usr/bin:/bin:/usr/sbin:/sbin',LANG:'en_US.UTF-8'}
function executable() {
  if(compiled)return compiled
  const dir=mkdtempSync(join(realpathSync(tmpdir()),'uniai-webkit-'))
  const target=join(dir,'page-check')
  const promise=(async()=>{
    try {
      check(process.platform==='darwin' && existsSync('/Library/Developer/CommandLineTools/usr/bin/swiftc') ||
        existsSync('/Applications/Xcode.app/Contents/Developer/Toolchains/XcodeDefault.xctoolchain/usr/bin/swiftc'),'需要安装 Apple 命令行工具')
      file(source)
      await exec('/usr/bin/xcrun',['swiftc','-module-cache-path',join(dir,'modules'),source,'-o',target],
        {cwd:dir,env:{...env,HOME:dir,TMPDIR:dir},timeout:120000,killSignal:'SIGKILL',maxBuffer:512*1024})
      rmSync(join(dir,'modules'),{recursive:true,force:true})
      return {dir,target}
    }catch(e){
      rmSync(dir,{recursive:true,force:true})
      throw new Error('无法准备 WebKit 验收程序，请核对 Apple 命令行工具。未执行网页检查。')
    }
  })()
  compiled=promise
  promise.catch(()=>{if(compiled===promise)compiled=undefined})
  return promise
}
export async function closePageChecker() {
  if(!compiled)return
  const promise=compiled
  compiled=undefined
  const object=await promise.catch(()=>null)
  if(object)rmSync(object.dir,{recursive:true,force:true})
}
export function validateSteps(steps){
  const label=s=>typeof s==='string' && s.trim() && s.length<=80 && s.isWellFormed() && !/[\0-\x1f\x7f]/.test(s)
  check(Array.isArray(steps) && steps.length<=6 && steps.every(x=>x && !Array.isArray(x) &&
    Object.keys(x).length===2 && label(x.click) && label(x.expect)), '浏览器验收只接受最多六组按钮名称 click 与预期文字 expect')
  return steps
}
export async function checkPage(url,signal,steps=[]){
  validateSteps(steps)
  const match=/^http:\/\/127\.0\.0\.1:(\d{4,5})\/\?preview=[a-f0-9]{32}$/.exec(url)
  check(match && +match[1]>1024 && +match[1]<=65535,'仅可检查本次工作台生成的临时预览')
  signal.throwIfAborted()
  const windows=process.platform==='win32'
  const engine=windows?'Edge WebView2':'WebKit'
  const runtime=windows?null:await executable()
  signal.throwIfAborted()
  async function inspectMac(){
    const {dir,target}=runtime
    const task=exec(target,[url],{cwd:dir,env:{...env,HOME:dir,TMPDIR:dir},
      signal,timeout:32000,killSignal:'SIGKILL',maxBuffer:8192})
    task.child.stdin.on('error',()=>{})
    task.child.stdin.end(JSON.stringify(steps))
    const {stdout}=await task
    return stdout
  }
  try{
    const stdout=windows?await (await import('../windows/webview.js')).inspectPage(url,steps,signal):await inspectMac()
    const {samples}=JSON.parse(stdout)
    check(Array.isArray(samples) && samples.length===2 && samples.every((r,i)=>r.width===[1280,390][i]),'视口检查未完成')
    const lines=samples.map(s=>s.width+' × '+s.height+'　'+(s.meaningful?'有内容':'无可见内容')+'，'+(s.overflow?'横向溢出':'宽度正常')+
      '，'+s.controls+' 个控件，'+s.brokenImages+' 处图片异常，'+s.errors+' 个加载或脚本错误'+
      (steps.length?' · 按钮验证 '+s.passed+' / '+steps.length+(s.fault?' · 第 '+(s.passed+1)+' 步'+['','未找到唯一按钮','按钮被遮挡','没有出现预期文字'][s.fault]:''):''))
    const ok=samples.every(s=>s.meaningful && !s.overflow && !s.errors && !s.brokenImages && s.passed===steps.length && !s.fault)
    return {ok,output:engine+' 渲染检查\n'+lines.join('\n'),metrics:samples,hash:sha(JSON.stringify([steps,samples]))}
  }catch(e){
    signal.throwIfAborted()
    const msg=windows && typeof e?.message==='string' && e.message.startsWith('暂时无法显示本机预览')?e.message:''
    throw new Error(msg || engine+' 未能完整渲染本机页面，未通过检查。')
  }
}
