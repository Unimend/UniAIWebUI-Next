import { check } from '../common.js'
import { checkSources } from '../executor/workspace.js'
import { verifyRoles } from '../executor/publish.js'
import { recordSubmission, reviewPassed } from '../executor/manager-proof.js'
import { prepare, arrange, develop, invalidate, savePlan, snapshot } from './manager-actions.js'
import { concise, valid } from './plan.js'
import { readyForApproval } from './auto-approval.js'
import { TaskPool } from './task-pool.js'

// A named path may point to an unchanged source or to a candidate. Freeze
// checks the latter. Never test the original in place of a proposed deletion.
async function examine(run,paths) {
  const {b,ws,store,signal}=run
  const results=[]
  for (const name of new Set(paths)) {
    signal.throwIfAborted()
    const file=b.proposal?.files.find(f=>f.name===name)
    if (file) {
      if (file.kind==='dir') results.push({name,ok:true,detail:'空目录路径已核对'})
      else if (file.hash===null) results.push({name,ok:false,detail:'本次候选已删除此文件，无法按文件检查'})
      continue
    }
    if (ws.source(name)===null) results.push({name,ok:false,detail:'没有该文件'})
    else {
      try {
        const detail=await ws.engine.checkSyntax(ws.base,name,signal)
        ws.source(name)
        results.push({name,ok:true,detail})
      } catch (e) {
        if (!e.invalidContent) throw e
        results.push({name,ok:false,detail:e.message.replaceAll(ws.base,'.').slice(0,500)})
      }
    }
  }
  checkSources(run.thread,b)
  store.save(b,'manager-check',{results})
  return results
}

async function reviewVersion(run,pool,action,review) {
  const {b,store,thread}=run,p=b.proposal
  const r=b.reviewer??=review
  if (action.review && action.review!==true) r.brief=review.brief
  b.reviewRequired=true
  r.depends=b.tasks.map(t=>t.id)
  r.status='waiting'
  delete r.verdict
  delete r.receipt
  savePlan(run)
  b.state='reviewing'
  store.save(b,'manager-review',{revision:p.revision})
  await run.task(r)
  pool.alive()
  b.state='working'
  checkSources(thread,b)
  store.save(b,'manager-review-result',{revision:p.revision,status:r.status,verdict:r.verdict})
}

async function runChecks(run,pool,a,plan,call,unseen) {
  const {b,store,ws,signal}=run
  const feedback={}
  const respond=reason=>({...feedback,reason})
  const dirty=ws.authors().some(job=>job.outputs?.length)
  const submit=a.onPass==='submit' || (!plan.tools.length && a.submit)
  const review=plan.review
  const needsVersion=Boolean(a.check || submit || review)
  if (dirty && needsVersion && (!b.proposal || a.check)) {
    invalidate(b)
    const frozen=await ws.freeze(signal,a.check??false)
    pool.alive()
    store.save(b,'frozen',{version:frozen.number,revision:frozen.revision,call,check:a.check??false})
  }
  if (Array.isArray(a.check)) feedback.observed=await examine(run,a.check)
  pool.alive()
  if (feedback.observed?.some(row=>!row.ok)) return respond('指定文件检查未通过，请先核对。')
  if (needsVersion && dirty && !b.proposal.checks.every(c=>c.ok))
    return respond('本版静态检查未通过，请处理检查结果或说明未完成项。')
  if (plan.tools.length) {
    feedback.tools=await run.host.projectJobs.run(run,plan.tools,a.browserSteps,call)
    pool.alive()
    if (feedback.tools.length!==plan.tools.length || feedback.tools.some(r=>!r.ok))
      return respond('有工程操作未通过，请先检查结果、处理问题或如实汇报。')
    if (!submit && !review) return respond('请核对本次工程操作结果，再自行决定提交、继续或结束。')
  }
  if (!needsVersion) return feedback
  if (!dirty) return respond('没有待写入的文件，可继续工作或直接答复。')
  if (b.notes.some(n=>n.status==='queued')) return feedback
  if (unseen && (submit || a.onPass==='review')) return respond('请先查看新回执，再决定是否提交或审查。')
  if (review) {
    await reviewVersion(run,pool,a,review)
    return respond('已返回独立审查结果，请决定后续处理。')
  }
  if (!submit) return feedback
  if (b.reviewer && (!valid(b,b.reviewer) || !reviewPassed(b,b.proposal.revision)))
    return respond('已请求的独立审查尚未通过本版，请处理意见、重新审查或说明阻塞。')
  return {...feedback,ready:true}
}

function finishWithoutWrite(run,response) {
  const {b,store}=run
  const parsed=response.parsed
  const text=parsed?.answer??response.raw
  check((!parsed || (!parsed.action || parsed.action==='answer') && typeof parsed.answer==='string') && !parsed?.files && !parsed?.tasks &&
    !parsed?.submit && (parsed || !/^\s*(\{|\x60\x60\x60json)/i.test(text)),'管家返回了无效的任务决定')
  concise(text,'管家答复')
  checkSources(run.thread,b)
  response.accept()
  b.answer=response.id
  b.unpublished=run.ws.authors().some(j=>j.outputs?.length)
  if (b.proposal) {
    b.endedDraft=b.proposal.revision
    delete b.proposal
  }
  store.save(b,'manager-conclusion',{call:response.id,unpublished:b.unpublished})
  run.complete(parsed?.memory)
}

export async function manage(run,first) {
  const {b,thread,ws,store}=run
  const pool=new TaskPool(run), seen=new Set()
  let response=first, invalid=0
  b.strategy='manager'
  b.steps=0
  try {
    while (true) {
      pool.alive()
      const a=response.parsed
      if (a?.action!=='work') {
        check(!pool.running.size && !b.tasks.some(j=>j.status==='waiting'),'助手仍在运行，请先等待或停止')
        check(!b.notes.some(n=>n.status==='queued'),'仍有未送达的补充指令')
        return finishWithoutWrite(run,response)
      }
      let plan,feedback={}
      try { plan=prepare(run,a) } catch (error) {
        check(++invalid<=2,error.message)
        feedback.reason=error.message
      }
      response.accept()
      b.state='working'
      b.steps++
      if (plan) b.description=plan.summary
      store.save(b,'manager-step',{step:b.steps,call:response.id,summary:plan?.summary,error:feedback.reason})
      if (plan) {
        if (a.files || plan.added.some(t=>t.kind==='write')) void ws.engine
        await arrange(run,pool,plan)
        if (a.files) {
          try {
            develop(run,a.files,response.id)
            invalid=0
          } catch (error) {
            if (!/替换片段不存在或不唯一|修改了同一文件|没有产生可提交的变化|同名文件已存在|同一批次存在同名、大小写冲突或嵌套文件|仅支持工程内普通文本文件|缺少局部修复依据|删除提案无效|新建目录提案无效|不支持该文件操作|需要有效的文件提案|文件须为不超过/.test(error.message)) throw error
            check(++invalid<=2,error.message)
            feedback.reason=error.message
          }
        } else invalid=0
        await pool.wait(a.wait??'all')
        checkSources(thread,b)
        const waiting=pool.unresolved()
        if (waiting.length) feedback.reason??='仍有进行中或未完成的助手。可等待、返工、停止或明确舍弃其结果。'
        if (!feedback.reason) {
          const unseen=plan.added.length || plan.retry.size || b.tasks.some(t=>!seen.has(t.call))
          feedback=await runChecks(run,pool,a,plan,response.id,unseen)
        }
        pool.alive()
        if (feedback.ready && !b.notes.some(n=>n.status==='queued')) {
          store.lock(()=>{
            checkSources(thread,b)
            recordSubmission(store,b,response.id,a.onPass==='submit'?feedback:null)
            verifyRoles(store,b,store.thread(b.thread),b.proposal.revision)
            readyForApproval(run)
          })
          return
        }
      }
      check(b.steps<32,'已达本批 32 次工作决定上限，未提交工程修改。已保留原文与候选记录。')
      const data=snapshot(run,seen)
      if (feedback.reason) data.reason=feedback.reason
      if (feedback.observed) data.observed=feedback.observed
      if (feedback.tools) data.toolResults=feedback.tools
      if (b.notes.some(n=>n.status==='queued')) data.reason='有补充指令，请结合新要求重新判断。'
      response=await run.broker.ask(run,null,'decide',data)
    }
  } finally {
    await pool.drain()
  }
}
