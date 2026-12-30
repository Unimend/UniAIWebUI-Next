import { join } from 'node:path'
import { linkSync, lstatSync, writeFileSync } from 'node:fs'
import { check, directory, file, sha } from '../common.js'
import { checkReceipts } from '../runtime/audit.js'

const inode = path => {
  const s = lstatSync(path, { throwIfNoEntry: false })
  return s && s.dev + '/' + s.ino
}
const target = run => join(run.sample, 'index.html')
const stage = run => join(run.priv, 'approved.html')
const resource = run => run.root_id + '/index.html'
const currentIntent = run => run.store.db.prepare('SELECT * FROM intents WHERE resource=?').get(resource(run))

function validate(run, revision) {
  const current = run.store.open(run.id)
  const proposal = run.last('proposal')
  const review = run.last('review')
  check(proposal && review?.verdict === 'pass' && review.checkPassed &&
    proposal.revision === revision && review.revision === revision, '缺少该版本的通过记录')
  check(current.epoch === proposal.epoch && current.manager === proposal.manager && current.manager, '管家任期或活动会话已变')
  checkReceipts(current, revision)
  check(directory(run.sample) === current.root_id && current.root_id === run.root_id, '目标目录已变')
  const page = file(join(run.version(review.version), 'index.html'))
  check(sha(page) === revision, '审查版本已变，退回 T04')
  return page
}

export function decide(run, revision, allow) {
  return run.store.locked(() => {
    validate(run, revision)
    check(!currentIntent(run) && !run.last('decision'), '审批已结束')
    check(!inode(target(run)), '目标已变，退回 T04')
    run.record('decision', { allow: allow === true, revision, scope: 'sample/index.html + STATE.md' })
  })
}

function authorized(run, revision) {
  const page = validate(run, revision)
  const decision = run.last('decision')
  check(decision?.allow === true && decision.revision === revision, '缺少本版本授权或已拒绝')
  return page
}

function verify(run, intent) {
  check(directory(run.sample) === run.root_id && inode(target(run)) === intent.stage_id &&
    inode(stage(run)) === intent.stage_id && sha(file(target(run))) === intent.revision,
    '结果待核对，禁止重发')
}

// This acceptance target is create-only. Hard linking a verified staging file
// makes publication atomic and fails on EEXIST even after the last check.
export function submit(run, revision, { afterLink } = {}) {
  const request = sha(run.id + '/T05/' + revision)
  const repeat = run.store.locked(() => {
    const page = authorized(run, revision)
    const intent = currentIntent(run)
    if (intent) {
      check(intent.request === request && intent.status === 'verified', '结果待核对，禁止重发')
      verify(run, intent)
      return true
    }
    check(!inode(target(run)), '目标已变，退回 T04')
    directory(run.priv)
    writeFileSync(stage(run), page, { flag: 'wx', mode: 0o400, flush: true })
    run.store.db.prepare("INSERT INTO intents VALUES(?,?,?,?,?,'pending')")
      .run(resource(run), request, run.id, revision, inode(stage(run)))
    run.record('intent', { request, revision })
    return false
  })
  if (repeat) return 'duplicate'
  return run.store.locked(() => {
    authorized(run, revision)
    const intent = currentIntent(run)
    check(intent?.request === request && intent.status === 'pending', '请求状态已变')
    check(!inode(target(run)) && inode(stage(run)) === intent.stage_id &&
      sha(file(stage(run))) === revision, '目标或暂存文件已变')
    linkSync(stage(run), target(run))
    afterLink?.()
    verify(run, intent)
    run.store.db.prepare("UPDATE intents SET status='verified' WHERE request=?").run(request)
    run.record('verified', { request, revision, recovered: false })
    return 'verified'
  })
}

export function reconcile(run) {
  return run.store.locked(() => {
    const intent = currentIntent(run)
    check(intent?.run === run.id, '没有该批次的写入意图')
    verify(run, intent)
    if (intent.status !== 'verified') {
      run.store.db.prepare("UPDATE intents SET status='verified' WHERE request=?").run(intent.request)
      run.record('verified', { request: intent.request, revision: intent.revision, recovered: true })
    }
    return intent.revision
  })
}

export function remember(run, summary) {
  run.store.locked(() => {
    const intent = currentIntent(run)
    check(intent?.status === 'verified' && intent.run === run.id, '写入结果未核实')
    authorized(run, intent.revision)
    verify(run, intent)
    check(typeof summary === 'string' && summary.trim() && summary.length <= 300, '记忆摘要无效')
    const content = ['# 夜航样例', '', '批次 ' + run.id, '已核验 sample/index.html',
      'SHA-256 ' + intent.revision, '', summary.trim(), ''].join('\n')
    const path = join(run.path, 'STATE.md')
    directory(run.path)
    if (!inode(path)) writeFileSync(path, content, { flag: 'wx', flush: true })
    check(file(path) === content, '记忆存在差异，待复核')
    if (!run.last('closed')) run.record('closed', { summary, revision: intent.revision })
  })
}
