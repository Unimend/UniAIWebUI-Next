import { setImmediate as yieldToRuntime } from 'node:timers/promises'
import { check, sha } from '../common.js'
import { checkPaths, readText, relativeName } from '../executor/files.js'
import { checkSubmission, reviewPassed } from '../executor/manager-proof.js'
import { receiptHash } from '../executor/publish.js'
import { versionId, Workspace } from '../executor/workspace.js'

// The durable T05 event is a stable pagination key even when two deliveries
// share a timestamp. Never scan live directories, client history or a replay.
const published = `
  SELECT j.seq,j.batch,j.thread,p.revision,t.folder,json_extract(t.doc,'$.title') AS title,
    json_extract(b.doc,'$.verified.time') AS time
  FROM journal j
  JOIN publications p ON p.batch=j.batch AND p.state='verified'
  JOIN batches b ON b.id=j.batch AND b.thread=j.thread
  JOIN threads t ON t.id=j.thread AND t.folder IS NOT NULL
  WHERE j.kind='verified' AND json_extract(j.data,'$.revision')=p.revision
    AND b.state IN ('closing','memory-pending','done')
    AND json_extract(t.doc,'$.id')=t.id AND json_extract(t.doc,'$.folder')=t.folder`

const identifier = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,100}$/.test(value)
const unavailable = '缺少对应的写后核验记录，或该版本的存档已变化'
const titleOf = title => String(title ?? '').split(/[\\/]/).at(-1) || '本机项目'

function dayRange(day) {
  if (day === '') return [0,Number.MAX_SAFE_INTEGER]
  check(typeof day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(day),'请选择有效日期')
  const date = new Date(day + 'T00:00:00')
  const [y,m,d] = day.split('-').map(Number)
  check(date.getFullYear() === y && date.getMonth()+1 === m && date.getDate() === d,'请选择有效日期')
  // A calendar day can be 23 or 25 hours at a daylight-saving transition.
  return [date.getTime(),date.setDate(date.getDate() + 1)]
}

// delivery() and verifyRoles() also require the original live folder, current
// session and permission. Those may legitimately change after publication.
function revisionFiles(store,ref) {
  const {batch,thread,revision,time,seq} = ref
  const b = store.batch(batch)
  const record = store.publication(batch)
  const p = b.proposal
  check(b.id === batch && b.thread === thread && b.folder === ref.folder && !b.cancelled && !b.partialStop &&
    ['closing','memory-pending','done'].includes(b.state) &&
    b.verified?.revision === revision && Number.isSafeInteger(time) && time === b.verified.time &&
    b.decision?.allow === true && b.decision.revision === revision && b.decision.command &&
    b.decision.command === record?.command && record.batch === batch && record.state === 'verified' &&
    record.revision === revision && p?.revision === revision && p.batch === batch &&
    record.inputs === sha(JSON.stringify(b.sources)) && versionId({...p,files:record.files}) === revision &&
    store.one("SELECT 1 FROM journal WHERE thread=? AND batch=? AND seq<? AND kind='authorized' " +
      "AND json_extract(data,'$.revision')=? AND json_extract(data,'$.command')=? ORDER BY seq DESC LIMIT 1",
      thread,batch,seq,revision,record.command),unavailable)
  if (b.strategy==='manager') checkSubmission(store,b)
  else check(!b.author && !b.submission,unavailable)
  check(reviewPassed(b,revision) &&
    [...b.tasks,b.reviewer].filter(Boolean).every(task => task.status === 'done' && task.seal === receiptHash(b,task)) &&
    p.inputs.count <= b.sources.length && p.inputs.digest === sha(JSON.stringify(b.sources.slice(0,p.inputs.count))) &&
    p.files.length > 0 && p.files.length === b.verified.count && p.checks.length === p.files.length &&
    p.checks.every((c,i) => c.ok === true && c.name === p.files[i].name && record.files[i].verified === true),unavailable)
  checkPaths(p.files.map(f => f.name))
  const ws = Workspace.openRevision(store.root,b)
  return p.files.map(f => {
    const author = [...b.tasks,b.author].find(task => task?.id === f.actor && task.kind === 'write')
    check(author?.outputs?.some(o => o.name === f.name && o.hash === f.hash && o.attempt === f.attempt &&
      o.actor === f.actor && o.before === f.before && o.bytes === f.bytes && o.kind === f.kind) &&
      b.sources.some(s => s.name === f.name && s.hash === f.before) && readText(ws.base,f.name).hash === f.before,unavailable)
    const text = ws.candidate(f)
    check(f.kind === 'dir' ? text === null && f.bytes === 0 : Buffer.byteLength(text ?? '') === f.bytes,unavailable)
    const action = f.kind === 'dir' ? 'mkdir' : text === null ? 'deleted' : f.before === null ? 'created' : 'modified'
    return {thread,title:titleOf(ref.title),batch,revision,number:p.number,time,status:'verified',
      action,name:f.name,bytes:f.bytes,hash:f.hash,text}
  })
}

function extract(store,req) {
  check(identifier(req.thread) && identifier(req.batch) && typeof req.revision === 'string' &&
    /^[a-f0-9]{64}$/.test(req.revision),'请指定产出所属的对话、批次和完整版本')
  relativeName(req.name)
  let item
  try {
    const ref = store.one(published + ' AND j.thread=? AND j.batch=? AND p.revision=?',
      req.thread,req.batch,req.revision)
    if (ref) item = revisionFiles(store,ref).find(file => file.name === req.name)
  } catch { throw new Error(unavailable) }
  check(item,unavailable)
  check(item.action !== 'deleted' && item.action !== 'mkdir','这次交付没有可导出的正文')
  return item
}

export async function handleOutputs(store,req) {
  if (req.op === 'output-text') return extract(store,req)
  check(req.op === 'outputs','未知产出操作')
  const {thread = '',query = '',date = '',limit = 12} = req
  let before = req.before ?? Number.MAX_SAFE_INTEGER
  check(Number.isSafeInteger(before) && before > 0 && Number.isInteger(limit) && limit > 0 && limit <= 24,
    '产出分页范围无效')
  check(thread === '' || identifier(thread),'请选择项目对话')
  check(typeof query === 'string' && query.isWellFormed() && query.length <= 256 && !query.includes('\0'),'请输入有效的检索文字')
  const needle = query.trim().toLowerCase()
  const [from,to] = dayRange(date)
  const threads = store.rows("SELECT id,json_extract(doc,'$.title') AS title FROM threads WHERE folder IS NOT NULL " +
    "AND json_extract(doc,'$.id')=id AND json_extract(doc,'$.folder')=folder ORDER BY updated DESC")
    .map(t => ({id:t.id,title:titleOf(t.title)}))
  check(!thread || threads.some(t => t.id === thread),'找不到该项目对话')
  const result = {threads,items:[],unavailable:0}
  let matches = 0
  // Page whole revisions. Yield between archives, including content
  // searches with no matches, to keep Runtime stop and note commands moving.
  for (;;) {
    const refs = store.rows(published + " AND j.seq<? AND (?='' OR j.thread=?) " +
      "AND json_extract(b.doc,'$.verified.time')>=? AND json_extract(b.doc,'$.verified.time')<? ORDER BY j.seq DESC LIMIT 24",
      before,thread,thread,from,to)
    for (const ref of refs) {
      if (matches === limit) return {...result,next:before}
      before = ref.seq
      await yieldToRuntime()
      let files
      try { files = revisionFiles(store,ref) }
      catch { result.unavailable++; continue }
      const count = result.items.length
      for (const {text,...item} of files) {
        if (needle && !item.name.toLowerCase().includes(needle) && !item.title.toLowerCase().includes(needle)) {
          const at = text?.toLowerCase().indexOf(needle) ?? -1
          if (at === -1) continue
          item.snippet = text.slice(Math.max(0,at-48),at+needle.length+72).toWellFormed()
        }
        result.items.push(item)
      }
      if (result.items.length > count) matches++
    }
    if (refs.length < 24) return result
  }
}
