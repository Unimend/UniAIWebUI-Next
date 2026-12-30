import { check, directory } from '../common.js'
import { pathIn, rootOf, readText } from '../executor/files.js'
import { versionId } from '../executor/workspace.js'

// A language-model summary is never the proof of publication. Construct the
// receipt only from the permission record, committed intent and observed data.
// This function has no path that can write to a project.
function verifiedRecord(store,t,b) {
  const record = store.publication(b.id)
  const rev = b.verified?.revision
  check(record?.state === 'verified' && record.batch === b.id && record.revision === rev &&
    b.decision?.allow === true && b.decision.revision === rev && record.command === b.decision.command &&
    b.proposal?.revision === rev && versionId(b.proposal) === rev &&
    versionId({...b.proposal, files:record.files}) === rev, '没有与本批相符的写后核验记录')
  check(t.id === b.thread && t.manager === b.manager && t.epoch === b.epoch && t.folder === b.folder, '项目或管家任期已改变')
  return record
}

export function delivery(store,t,b) {
  const record=verifiedRecord(store,t,b)
  const root = rootOf(t)
  for (const f of record.files) {
    if (f.kind === 'dir') {
      check(directory(pathIn(root,f.name,{expectedParents:f.parents})) === f.stage, '核验后目录又有变动，请先核对 · ' + f.name)
      continue
    }
    const actual = readText(root,f.name,{expectedParents:f.parents})
    check(actual.hash === f.hash && (!f.hash || actual.identity === f.stage), '核验后目标又有变动，请先核对 · ' + f.name)
  }
  return describe(b,record)
}

// Read the verified evidence at the time of a past delivery. Never infer the
// current contents of a project from this historical receipt.
export function pastDelivery(store,t,b) {
  return describe(b,verifiedRecord(store,t,b))
}
function describe(b,record) {
  return { status:'written_and_verified', receipt:record.revision.slice(0,16),
    ...(b.decision.method==='ai'?{approval:'ai'}:{}),
    approvedAt:b.decision.time, verifiedAt:b.verified.time,
    changes:record.files.map(f => ({ name:f.name, action:f.kind==='dir'?'mkdir':!f.hash?'deleted':f.before?'modified':'created', sha256:f.kind==='dir'?null:f.hash })) }
}

// Validate the delivery statement against T05 independently of any note.
const pending = /(?:尚未|还未|没有|未曾|并未|还没|未)(?:进行|完成|正式|真正|实际|获批|批准|审批|通过|对项目|向工程|向项目|将文件|最终|授权|的|[，、\s]){0,6}(?:写入|落盘|提交|发布|审批|授权|批准|核验)|(?:仍需|仍待|待你|等待|请你|请您|请审阅|请确认|等您|有待|待)(?:你|您|用户|用户的|您的|你的|确认|本次|最终|手动|正式|后|并|是否|予以|的|[，、\s]){0,5}(?:审批|授权|批准|批准写入|写入|落盘)|(?:not (?:yet )?(?:written|committed|applied)|(?:pending|awaiting) (?:your )?approval)/i
export function conflictingReport(parsed) {
  return pending.test(String(parsed?.answer))
}
export function validateReport(parsed, receipt) {
  check(typeof parsed?.answer === 'string' && parsed.answer.trim(),
    '管家没有返回明确的结论，请核对收尾原文')
  if (!receipt) return
  check(parsed.receipt === receipt.receipt && !conflictingReport(parsed),
    '文件已经写入并核验，管家回复与核验记录不一致，未保存为记忆。可只重新收尾。')
}
