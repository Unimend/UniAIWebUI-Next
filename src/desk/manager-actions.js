import { check } from '../common.js'
import { currentInputs, recordDraft } from '../executor/manager-proof.js'
import { relativeName } from '../executor/files.js'
import { buildTasks, concise, makeReviewer, shortReceipt, valid } from './plan.js'
import {toolPlan} from './project-jobs.js'
import { projectReceipt } from './return-materials.js'

const unique = (list,label) => {
  check(Array.isArray(list) && new Set(list).size===list.length,label+'列表无效或重复')
  return list
}
const active = t => ['running','stopping'].includes(t.status)
const allowed = new Set(['action','summary','files','withdraw','tasks','retry','discard','stop','wait','check','review','submit','tools','browserSteps','onPass'])

// Validate the whole graph before stopping anyone. Discarding a parent must
// also dispose of its old descendants. New jobs can then use fresh ids.
export function prepare(run,a) {
  const {b}=run
  check(a?.action==='work' && Object.keys(a).every(k=>allowed.has(k)),'请按 work 格式选择操作，不支持任意命令或额外控制字段')
  const summary=shortReceipt(concise(a.summary,'本步说明'),b.managerCall)
  const stop=unique(a.stop??[],'停止')
  const discard=unique([...new Set([...stop,...unique(a.discard??[],'舍弃')])],'舍弃')
  check(discard.every(id=>b.tasks.some(j=>j.id===id)),'仅允许停止或舍弃当前任务中的助手')
  check(discard.every(id=>stop.includes(id) || !active(run.job(id))),'助手仍在运行，请先 stop')
  const kept=b.tasks.filter(t=>!discard.includes(t.id))
  check(!kept.some(t=>t.depends.some(id=>discard.includes(id))),'还有依赖该助手的分支，请一并舍弃后重新安排')
  check(Array.isArray(a.retry??[]),'返工列表无效')
  const retry=new Map()
  for (const item of a.retry??[]) {
    const job=kept.find(j=>j.id===item?.id)
    check(job && !active(job) && !retry.has(job.id) && job.status!=='waiting','只可返工已结束且未舍弃的助手')
    check(!['failed','stopped'].includes(job.status) || !job.session || validBinding(run,job),
      '上次调用没有可靠的会话回执，请核对后舍弃或改派，不自动重发')
    retry.set(job.id,concise(item.brief,'返工要求',4000))
  }
  for (const t of kept) {
    if (!t.ancestors.some(id=>retry.has(id))) continue
    check(!active(t),'仍有下游助手在运行，请等待或停止后再返工')
    if (!retry.has(t.id)) retry.set(t.id,'上游已返工，请根据最新结果复核本项。')
  }
  check(Array.isArray(a.tasks??[]),'助手任务列表无效')
  const added=a.tasks?.length ? buildTasks(a.tasks,{...b,retiredTasks:[...(b.retiredTasks??[]),...discard.map(id=>({id}))]},run.thread,kept) : []
  const withdraw=unique(a.withdraw??[],'撤回')
  check(withdraw.every(path=>b.author?.outputs.some(f=>f.name===path)),'只能撤回管家自己的候选文件')
  check(a.files===undefined || Array.isArray(a.files) && a.files.length>0,'管家开发需要非空文件列表')
  check(!a.files || run.thread.permission==='confirm','该项目目前只允许读取')
  check([undefined,true,false].includes(a.submit) && [undefined,'all','next','none'].includes(a.wait),'提交或等待参数无效')
  check([undefined,false,true].includes(a.check) || Array.isArray(a.check) && a.check.length && a.check.length<=12,'检查参数无效')
  if (Array.isArray(a.check)) for (const path of unique(a.check,'检查')) relativeName(path)
  check([undefined,'decide','review','submit'].includes(a.onPass),'onPass 只能选择 decide、review 或 submit')
  const tools=toolPlan(run,a.tools,a.browserSteps)
  if (a.onPass!==undefined) {
    check(a.check || tools.some(t=>['test','build','preview','dev','browser','unity'].includes(t)),
      'onPass 需要本步明确指定检查或测试')
    check((a.submit===undefined || a.submit===(a.onPass==='submit')) &&
      (a.review===undefined || Boolean(a.review)===(a.onPass==='review')),
      '请只选一项通过后的动作，独立审查需看完结果再提交')
  }
  check([undefined,true,false].includes(a.review) || (a.review && typeof a.review==='object' && !Array.isArray(a.review)),'审查参数无效')
  const review=(a.review || a.onPass==='review') ? makeReviewer(b,[...kept,...added],a.review) : null
  if (review && b.reviewer && typeof a.review==='object')
    check(review.client===b.reviewer.client,'已开始的独立审查必须使用同一个审查会话')
  check(a.files || added.length || withdraw.length || retry.size || discard.length || a.check || review || a.submit || a.wait || tools.length,'请指定下一项工作，或直接答复')
  return {summary,added,discard,stop,withdraw,retry,review,tools}
}

function validBinding({store,b,thread},job) {
  const record=store.verifiedSession(thread,b.id+'/'+job.id,job.client)
  return record && record.id===job.session && record.cursor===job.call
}

export function invalidate(b) {
  delete b.proposal
  if (b.reviewer) {
    b.reviewer.status='waiting'
    delete b.reviewer.seal
    delete b.reviewer.verdict
    delete b.reviewer.receipt
    delete b.reviewer.error
  }
}

export function savePlan(run) {
  const {b,store}=run
  store.save(b,'plan',{tasks:b.tasks.map(t=>t.id),review:Boolean(b.reviewer),strategy:b.strategy})
}

export async function arrange(run,pool,p) {
  const {b,store}=run
  if (p.stop.length) await pool.stop(p.stop)
  pool.alive()
  if (p.withdraw.length || p.added.length || p.retry.size || p.discard.length) invalidate(b)
  if (p.withdraw.length) {
    b.author.outputs=b.author.outputs.filter(f=>!p.withdraw.includes(f.name))
    if (!b.author.outputs.length) delete b.author
    store.save(b,'manager-withdraw',{paths:p.withdraw})
  }
  for (const id of p.discard) {
    const [job]=b.tasks.splice(b.tasks.findIndex(j=>j.id===id),1)
    job.retired=true
    if (job.status==='waiting') job.status='stopped'
    b.retiredTasks??=[]
    b.retiredTasks.push(job)
    store.save(b,'manager-discard',{actor:id,call:job.call,status:job.status})
  }
  for (const [id,fix] of p.retry) {
    const task=run.job(id)
    task.status='waiting'
    task.fix=fix
    delete task.seal
    delete task.receipt
  }
  b.tasks.push(...p.added)
  if (b.reviewer) b.reviewer.depends=b.tasks.map(j=>j.id)
  savePlan(run)
}

// A manager may edit several times. Every accepted file keeps its original
// attempt, even if a later attempt touches only a different file.
export function develop(run,files,call) {
  const {b,ws,store}=run
  const task={id:'manager',kind:'write',client:b.client,session:b.session,summary:b.description,
    outputs:b.author?.outputs,attempt:b.draftAttempt=(b.draftAttempt??0)+1}
  ws.apply(task,files)
  invalidate(b)
  b.author=task
  recordDraft(store,b,call)
}

export function snapshot(run,seen) {
  const {b}=run
  const p=b.proposal
  const receipts=[]
  const budget={remaining:24*1024}
  const tasks=b.tasks.map(j=>{
    const current=valid(b,j)
    if (current && !seen.has(j.call)) {
      receipts.push(projectReceipt(run,j,budget))
      seen.add(j.call)
    }
    if (!currentInputs(b,j) && j.status==='done')
      return {id:j.id,status:'stale',attempt:j.attempt,error:'所用管家候选已更新，请返工或舍弃此分支'}
    return {id:j.id,status:j.status,attempt:j.attempt,...(current?{record:j.call,outputs:j.outputs?.map(f=>f.name)}:{error:j.error})}
  })
  const r=b.reviewer
  return {tasks,receipts,own:b.author?.outputs.map(f=>f.name)??[],
    review:r && {status:r.status,verdict:r.verdict,summary:r.receipt,authors:r.authors,error:r.error,revision:r.input},
    revision:p?.revision,checks:p?.checks.map(({name,ok,detail,integrityOnly})=>({name,ok,detail,...(integrityOnly?{integrityOnly}:{})})),
    remaining:32-b.steps}
}
