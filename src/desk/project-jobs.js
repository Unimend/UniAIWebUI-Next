import {check,sha} from '../common.js'
import {candidateVersion} from '../executor/approval-proof.js'
import {relativeName,rootOf} from '../executor/files.js'
import {checkSources} from '../executor/workspace.js'
import {checkPage,closePageChecker,validateSteps} from '../executor/page-check.js'
import {uuid} from './ledger.js'

export const operations=Object.freeze({
  test:'项目测试',build:'构建项目',install:'安装锁定依赖',preview:'临时预览',dev:'Vite 开发服务',browser:'浏览器验收',
  'git-status':'Git 状态','git-diff':'Git 变更统计',unity:'Unity C# 检查'
})
const git=name=>['git-status','git-diff'].includes(name)
export function toolPlan(run,tools,steps){
  if(steps!==undefined){
    check(Array.isArray(tools) && tools.includes('browser'),'按钮步骤只能用于浏览器验收')
    validateSteps(steps)
  }
  if(tools===undefined)return []
  check(Array.isArray(tools) && tools.length && tools.length<=5 && new Set(tools).size===tools.length,'每步最多五项不同的工程操作')
  check(tools.every(s=>typeof s==='string' && Object.hasOwn(operations,s)),'仅支持工作台列出的工程操作，不能自定义命令')
  check(run.thread.projectTools===true,'该项目未授权管家调用工程工具。请说明需要的操作，也可以从工作台手动运行。')
  check((run.b.tools?.length??0)+tools.length<=16,'当前批次工程操作次数已达上限')
  return tools
}

const safeError=e=>String(e.message??'操作未完成').split('\n')[0].slice(0,320)
function publicResult(tool,x,start) {
  return {tool,ok:x.ok===true,ms:Date.now()-start,output:String(x.output??'').slice(0,12000),
    exitCode:Number.isInteger(x.exitCode)?x.exitCode:null,...(x.hash?{hash:x.hash}:{}),...(x.metrics?{metrics:x.metrics}:{})}
}

async function invoke(opts) {
  const {tool,signal,steps,...params}=opts
  const {runProjectTool}=await import('../executor/project-tools.js')
  const devProbe=tool==='dev' && !opts.keepPreview
  if(tool!=='browser' && !devProbe)return runProjectTool(opts)
  const result=await runProjectTool({...params,signal,tool:devProbe?'dev':'preview',keepPreview:true})
  if(!result.preview||!result.ok)return {...result,ok:false,tool}
  try{
    const report=await checkPage(result.preview.url,signal,steps)
    return {...report,tool,output:(devProbe?'Vite 开发服务 · ':'')+report.output,hash:sha(JSON.stringify([result.hash,report.hash])),exitCode:report.ok?0:1}
  }finally{await result.preview.close()}
}

// The assistant can only run named offline operations, on an isolated
// snapshot. Direct desk actions have their own idempotency key and do not
// inject output or wake a model.
export class ProjectJobs {
  active=new Map()
  preview=new Map()
  constructor(store,runner=invoke) {
    this.store=store
    this.runner=runner
    store.db.exec("CREATE TABLE IF NOT EXISTS project_runs(id TEXT PRIMARY KEY,thread TEXT NOT NULL REFERENCES threads(id),started INTEGER NOT NULL,state TEXT NOT NULL,result TEXT NOT NULL); CREATE INDEX IF NOT EXISTS project_runs_by_thread ON project_runs(thread,started)")
    for(const row of store.rows("SELECT * FROM project_runs WHERE state='running'")) {
      this.save(row.thread,row.id,row.started,'interrupted',{...JSON.parse(row.result),ok:false,output:'服务中断，未自动重试。'})
    }
  }
  save(thread,id,started,state,result){
    this.store.exec('INSERT INTO project_runs VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET state=excluded.state,result=excluded.result',
      id,thread,started,state,JSON.stringify(result))
    this.store.event(thread,null,'project-tool',{id,state,tool:result.tool})
  }
  inspect(thread){
    const rows=this.store.rows('SELECT * FROM project_runs WHERE thread=? ORDER BY started DESC,rowid DESC LIMIT 12',thread)
    const current=this.preview.get(thread)
    return {jobs:rows.map(({id,started,state,result})=>({id,started,state,...JSON.parse(result)})),
      ...(current?.expiresAt>Date.now() && current.alive?.()!==false?{preview:{...(process.platform==='win32'?{desktop:true}:{}),url:current.url,expiresAt:current.expiresAt,id:current.id,...(current.dev?{dev:true}:{})}}:{})}
  }
  async stopPreview(thread){
    const current=this.preview.get(thread)
    if(!current)return
    clearTimeout(current.timer)
    this.preview.delete(thread)
    await current.close()
    this.store.event(thread,null,'preview-closed',{id:current.id})
  }
  async openFilePreview(project,relPath,signal){
    const thread=project.id
    check(project.path,'请先选择一个工程')
    const root=rootOf(project)
    relativeName(relPath)
    check(/\.html?$/i.test(relPath),'仅支持预览 HTML 网页文件')
    check(!this.active.has(thread),'请等待当前工程任务结束')
    await this.stopPreview(thread)
    const {previewFile}=await import('../executor/project-preview.js')
    const res=await previewFile(root,relPath,{keepPreview:true,signal})
    const id=uuid()
    const timer=setTimeout(()=>{if(this.preview.get(thread)?.id===id)this.stopPreview(thread).catch(()=>{})},Math.max(0,res.preview.expiresAt-Date.now()))
    timer.unref()
    const entry={...res.preview,id,timer}
    this.preview.set(thread,entry)
    this.store.event(thread,null,'preview-opened',{id,path:relPath})
    if(process.platform==='win32'){
      try{await (await import('../windows/webview.js')).showPreview(entry)}
      catch(e){await this.stopPreview(thread);throw e}
    }
    return {ok:true,id,url:entry.url,desktop:process.platform==='win32'}
  }
  begin(project,req){
    const thread=project.id
    check(project.path,'请先选择一个工程')
    rootOf(project)
    if(req.op==='stop-preview'){
      check(this.preview.get(thread)?.id===req.job,'该预览已关闭或过期')
      return {id:req.job,start:()=>this.stopPreview(thread).catch(()=>{})}
    }
    if(req.op==='cancel-tool'){
      const job=this.active.get(thread)
      check(job && job.id===req.job,'工程操作已结束或更换')
      return {id:req.job,start:()=>job.controller.abort()}
    }
    check(!this.active.has(thread) && !this.store.active(thread),'请等待当前工程任务结束')
    const {tool,online=false}=req
    check(typeof tool==='string' && Object.hasOwn(operations,tool) && typeof online==='boolean','不支持此工程操作')
    check(!online || tool==='install' && req.grant==='npm-ci-once','联网安装需要单独确认')
    check(Object.keys(req).every(k=>['op','thread','tool','online','grant'].includes(k)),'工程操作不接受自定义的命令、路径或参数')
    const id=uuid(),start=Date.now(),controller=new AbortController()
    this.save(thread,id,start,'running',{tool,online})
    const job={id,controller}
    return {id,start:()=>{
      this.active.set(thread,job)
      job.promise=(async()=>{
        const signal=controller.signal
        const keepPreview=tool==='preview'||tool==='dev'
        let res
        try{
          if(keepPreview)await this.stopPreview(thread)
          signal.throwIfAborted()
          res=await this.runner({project,tool,signal,online,keepPreview})
          signal.throwIfAborted()
          rootOf(project)
          if(res.ok && keepPreview && res.preview){
            const timer=setTimeout(()=>{if(this.preview.get(thread)?.id===id)this.stopPreview(thread).catch(()=>{})},Math.max(0,res.preview.expiresAt-Date.now()))
            timer.unref()
            this.preview.set(thread,{...res.preview,id,timer})
          }
          this.save(thread,id,start,res.ok?'done':'failed',{...publicResult(tool,res,start),online})
        }catch(e){
          if(res?.preview)await res.preview.close().catch(()=>{})
          this.save(thread,id,start,signal.aborted?'stopped':'failed',{tool,online,ms:Date.now()-start,ok:false,output:signal.aborted?'已停止':safeError(e)})
        }finally{this.active.delete(thread)}
      })()
    }}
  }
  async run(run,tools,steps,call){
    const {b,store,ws,thread:project,signal}=run
    const list=[]
    const version=()=>candidateVersion(ws.authors().flatMap(t=>t.outputs??[]))
    const expected=version()
    for(const tool of tools) {
      signal.throwIfAborted()
      checkSources(project,b)
      check(store.thread(project.id).projectTools===true,'工程操作权限已变化')
      const start=Date.now()
      b.activeTool={tool,started:start}
      store.save(b,'tool-start',{tool,call,version:expected})
      let result
      try{
        const res=await this.runner({project,tool,signal,online:false,keepPreview:false,ws:git(tool)?undefined:ws,...(steps && tool==='browser'?{steps}:{})})
        result=publicResult(tool,res,start)
        if(tool==='browser' && steps?.length)result.steps=steps
      }catch(e){
        result={tool,ok:false,output:signal.aborted?'已停止':safeError(e),ms:Date.now()-start}
      }finally{delete b.activeTool}
      b.tools??=[]
      result.version=expected
      result.call=call
      if (expected!==version()) {
        result.ok=false
        result.output='工程操作期间候选版本已变化，请重新检查。'
      }
      b.tools.push(result)
      list.push({...result,output:result.output.slice(-4300)})
      store.save(b,'tool-completed',{tool,call,ms:result.ms,ok:result.ok,version:result.version,hash:result.hash})
      signal.throwIfAborted()
      checkSources(project,b)
      if(!result.ok)break
    }
    return list
  }
  async close(){
    for(const item of this.active.values())item.controller.abort()
    await Promise.allSettled([...this.active.values()].map(item=>item.promise))
    await Promise.allSettled([...this.preview.keys()].map(k=>this.stopPreview(k)))
    await closePageChecker()
    const module=await import('../executor/project-tools.js').catch(()=>null)
    await module?.closeProjectTools?.()
  }
}
