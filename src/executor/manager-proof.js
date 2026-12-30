import { check, sha } from '../common.js'
import { candidateVersion } from './approval-proof.js'

// A helper sees the manager's selected files as they were at dispatch.
// The manager may keep working, but stale evidence cannot authorize a write.
export function currentInputs(b,job) {
  return !job?.managerInputs || job.managerInputs.every(old=>b.author?.outputs.some(f=>
    old.name===f.name && old.hash===f.hash && old.attempt===f.attempt && old.actor==='manager'))
}

const conflict = '管家的决定、原始回执或候选版本已变化'
const digest = value => sha(JSON.stringify(value))

// A direct author remains the project manager. Never invent an assistant
// session or relax the receipt checks for assistants that really exist.
function decision(store,b,call) {
  const row=store.entry(call)
  check(row.thread===b.thread && row.batch===b.id && row.actor==='manager' && row.kind==='turn' &&
    row.meta.done && row.meta.state==='done' && row.meta.session===b.session && row.meta.client===b.client &&
    !row.meta.superseded && ['manager','decide','inspect','supplement'].includes(row.meta.stage),conflict)
  const receipt=store.one("SELECT data FROM journal WHERE thread=? AND batch=? AND kind='receipt' AND json_extract(data,'$.id')=?",b.thread,b.id,call)
  const proof=receipt && JSON.parse(receipt.data)
  check(proof?.actor==='manager' && proof.sourceHash===sha(row.output),conflict)
  const action=JSON.parse(row.output.trim().replace(/^\x60\x60\x60(?:json)?\s*/i,'').replace(/\x60\x60\x60$/,'').trim())
  check(action.action==='work',conflict)
  return action
}

export function recordDraft(store,b,call) {
  const a=b.author
  check(a.id==='manager' && a.kind==='write' && decision(store,b,call).files?.length,conflict)
  const files=a.outputs.filter(f=>f.attempt===a.attempt)
  store.save(b,'manager-draft',{call,attempt:a.attempt,files:files.map(digest)})
}

function evidence(b) {
  return {
    call:b.submission,revision:b.proposal.revision,session:b.session,
    actors:digest([b.id,b.manager,b.epoch,b.client,b.author??null,b.tasks.map(j=>[j.id,j.seal]),
      b.reviewer?.seal??null,b.reviews,b.reviewRequired===true]),
    inputs:digest(b.sources),
    ...(b.afterPass?{afterPass:digest([b.afterPass,b.tools??[]])}:{})
  }
}

// A conditional decision is not rewritten into a synthetic "submit" turn.
// Check its original action against this call's results, not a previous green
// run or a candidate with the same names but different contents.
function checkIntent(store,b,call) {
  const a=decision(store,b,call)
  if (a.onPass===undefined) {
    check(a.submit===true && !b.afterPass,conflict)
    return
  }
  const p=b.proposal, condition=b.afterPass
  check(a.onPass==='submit' && !a.review && condition?.call===call &&
    condition.revision===p.revision && p.checks.every(c=>c.ok===true),conflict)
  const tools=a.tools??[],all=b.tools??[],results=all.filter(r=>r.call===call)
  check((a.check || tools.length) && results.length===tools.length,conflict)
  const version=candidateVersion(p.files)
  for (const [i,result] of results.entries()) {
    check(result===all[all.length-results.length+i] && result.tool===tools[i] &&
      result.ok===true && result.version===version,conflict)
    if (result.tool==='browser') check(digest(result.steps??[])===digest(a.browserSteps??[]),conflict)
  }
  if (a.check===true) check(p.checks.every(c=>!c.integrityOnly && c.items?.some(i=>i.kind==='manifest')),conflict)
  const original=[]
  if (Array.isArray(a.check)) for (const name of a.check) {
    const row=p.checks.find(c=>c.name===name)
    if (row) check(!row.integrityOnly,conflict)
    else original.push(name)
  }
  check(condition.observed.length===original.length && condition.observed.every((row,i)=>
    row.ok===true && original[i]===row.name && b.sources.some(f=>f.name===row.name && f.hash)),conflict)
}

export function recordSubmission(store,b,call,afterPass) {
  if (afterPass) b.afterPass={call,revision:b.proposal.revision,observed:afterPass.observed??[]}
  checkIntent(store,b,call)
  b.submission=call
  store.save(b,'manager-submit',evidence(b))
}

// Also used when displaying an earlier verified delivery. That check does
// not need today's login or a cursor that has already moved past approval.
export function checkSubmission(store,b) {
  check(b.strategy==='manager',conflict)
  checkIntent(store,b,b.submission)
  const saved=store.one("SELECT data FROM journal WHERE thread=? AND batch=? AND kind='manager-submit' ORDER BY seq DESC LIMIT 1",b.thread,b.id)
  check(saved && digest(JSON.parse(saved.data))===digest(evidence(b)),conflict)
  if (!b.reviewer) check(!b.reviewRequired && !b.reviews.length,conflict)
  if (!b.author) return
  const a=b.author
  check(a.id==='manager' && a.kind==='write' && a.client===b.client && a.session===b.session &&
    a.outputs.length>0 && a.outputs.every(f=>f.actor==='manager' && f.attempt<=a.attempt),conflict)
  const drafts=store.rows("SELECT data FROM journal WHERE thread=? AND batch=? AND kind='manager-draft'",b.thread,b.id)
    .map(x=>JSON.parse(x.data))
  for (const attempt of new Set(a.outputs.map(f=>f.attempt))) {
    const draft=drafts.find(x=>x.attempt===attempt)
    const files=a.outputs.filter(f=>f.attempt===attempt)
    check(draft && draft.call<=b.submission,conflict)
    const change=decision(store,b,draft.call)
    check(files.every(f=>draft.files.includes(digest(f)) && change.files.some(p=>p.path===f.name)),conflict)
  }
}

export function reviewPassed(b,revision) {
  const job=b.reviewer, last=b.reviews.at(-1)
  if (!job) return b.strategy==='manager' && !b.reviewRequired && !last
  return job.kind==='review' && job.input===revision && job.verdict==='pass' &&
    last?.revision===revision && last.verdict==='pass' && last.call===job.call
}
