import { lstatSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { HISTORY, check, sha } from '../common.js'
import { Workspace } from '../executor/workspace.js'
import { Ledger } from './ledger.js'

// This is an opt-in view of ONE synthetic acceptance fixture. Nothing here
// shares the user's live ledger, launches a provider, or resolves a real path.
const root = join(HISTORY,'validation','state')
const thread = 'dea272cb-dba2-49c9-ae33-77946c08a3ea'
const completed = [
  '414403bb-c2f1-4e6f-acb3-01ed25c2b74b','fa47fdf5-9e71-4b3c-bda0-0205ca5cd6b0',
  '09f9c2e1-e82d-4cb7-89ab-2ef674d8a192','3f7afea6-3b3a-4caa-aee2-66b3be8de64f',
  '2722ce1b-fe09-4428-8dd5-b396b2b99848','7ee5ce42-4fb3-4262-812c-d3a1c8a63e89'
]
const titles = ['记住第一条约定','切到 Codex','切回 Gemini','第一次交付','第二次交付','三位助手并行核对']
const allowed = new Set(['state','entries','evidence','changes','record','search'])
export function hasReplay() {
  try {
    const path=join(root,'desk.sqlite'),stat=lstatSync(path)
    return stat.isFile() && stat.nlink===1 && stat.uid===process.getuid() && realpathSync(path)===path
  } catch { return false }
}

function redact(key,value) {
  if (['command','keys','folder','path'].includes(key)) return undefined
  if (typeof value==='string' && /^(?:session|reportSession)$/.test(key)) return sha(value).slice(0,10)
  return value
}
function read(store,req,viewBatch) {
  const t=store.thread(thread)
  check(t.manager==='0df29ffb-40e1-48d2-a65f-f9418ee4049b' && store.threads().length===1,'验收项目不匹配')
  if (req.op==='state') {
    const rt={store,broker:{isImmediate:()=>false}}
    const batches=completed.map((id,i)=>{
      const b=store.batch(id)
      check(b.thread===thread && b.state==='done' && b.manager===t.manager,'验收批次记录异常')
      return {...viewBatch(rt,b), label:titles[i]}
    })
    return { thread,threads:[{id:thread,manager:t.manager,epoch:t.epoch,title:'春潮',archived:true}],
      cursor:store.cursor(),memory:t.memory.filter(m=>completed.includes(m.batch)),batches,
      clients:[{id:'gemini',name:'Gemini'},{id:'codex',name:'Codex'}] }
  }
  if (req.op==='search') return store.search(thread,req.query).filter(row=>completed.includes(row.batch))
  if (req.op==='record') {
    const row=store.entry(req.id)
    check(row.thread===thread && completed.includes(row.batch),'该原文不属于本次回放')
    return row
  }
  check(completed.includes(req.batch),'该批次不属于本次回放')
  const b=store.batch(req.batch)
  check(b.thread===thread && b.state==='done','回放批次未完成')
  if (req.op==='entries') return store.entries(b.id,req.actor).filter(row=>row.thread===thread)
  if (req.op==='evidence') return store.rows("SELECT * FROM journal WHERE thread=? AND batch=? AND kind<>'delta' ORDER BY seq",thread,b.id)
    .map(e=>({...e,data:JSON.parse(e.data)}))
  check(req.op==='changes' && b.proposal?.revision && b.proposal.revision===req.revision, '版本已改变')
  const ws=Workspace.openRevision(store.root,b)
  return b.proposal.files.map(f=>({...f,diff:ws.diff(f),text:ws.candidate(f)}))
}

export function replay(req,viewBatch) {
  check(allowed.has(req?.op) && (!req.thread || req.thread===thread), '验收回放只允许读取本批存档')
  check(hasReplay(),'这台机器没有春潮验收存档')
  const store=new Ledger(root,{readOnly:true})
  try { return JSON.parse(JSON.stringify(read(store,req,viewBatch),redact)) }
  finally { store.close() }
}
