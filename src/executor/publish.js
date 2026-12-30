import { dirname, join, sep } from 'node:path'
import { closeSync, constants, fchmodSync, fstatSync, fsyncSync, linkSync, mkdirSync, openSync, readFileSync,
  renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { check, directory, sha, windows } from '../common.js'
import { checkPaths, folded, identity, info, MAX_FILE, pathIn, readText, rootOf } from './files.js'
import { checkSources, matching, versionId, Workspace } from './workspace.js'

import {proveApproval} from './approval-proof.js'
import { checkSubmission, currentInputs, reviewPassed } from './manager-proof.js'

const newFileMode=windows?0o666:0o644

export function receiptHash(b, task) {
  return sha(JSON.stringify([b.id, b.epoch, task.id, task.kind, task.client, task.session, task.call,
    task.attempt, task.input, task.depends, task.receipt, task.verdict, task.outputs ?? [],
    ...(task.sourceHash ? [task.sourceHash] : []), ...(task.managerInputs?[task.managerInputs]:[]),
    ...(task.returns?[task.returns]:[])]))
}

export function verifyRoles(store, b, thread, revision) {
  check(thread.id === b.thread && thread.folder === b.folder && thread.permission === 'confirm', '工程只读或身份已变化')
  check(thread.manager === b.manager && thread.epoch === b.epoch && thread.client === b.client &&
    b.session && store.verifiedSession(thread, 'manager', b.client)?.id === b.session, '管家任期或活动会话已失效')
  const p = b.proposal
  check(p?.batch === b.id && p.revision === revision && versionId(p) === revision, '申请版本与审查版本不一致')
  check(p.inputs.count <= b.sources.length && p.inputs.digest === sha(JSON.stringify(b.sources.slice(0,p.inputs.count))),
    '审查依据已变化')
  checkPaths(p.files.map(f => f.name))
  check(p.files.length > 0 && p.checks.length === p.files.length &&
    p.checks.every((c,i) => c.ok === true && c.name === p.files[i].name), '存在未通过的检查')
  const review = b.reviewer
  if (b.strategy==='manager') {
    checkSubmission(store,b)
    check(store.verifiedSession(thread,'manager',b.client).cursor===b.submission,'提交后管家会话已变化')
  } else check(!b.author && !b.submission && review, '缺少独立审查通过记录')
  const actors = [...b.tasks,review].filter(Boolean)
  const sessions = new Set([b.session])
  for (const task of actors) {
    const active = task && store.verifiedSession(thread, b.id + '/' + task.id, task.client)
    check(active && active.id === task.session && active.cursor === task.call && !sessions.has(task.session) &&
      b.allowed.includes(task.client) && currentInputs(b,task) && task.status === 'done' && task.seal === receiptHash(b, task), '缺少独立、有效的助手回执')
    if (task.sourceHash) check(sha(store.entry(task.call).output) === task.sourceHash, '助手原文与已核验的版本不符')
    sessions.add(task.session)
  }
  const outputs = [...b.tasks,b.author].filter(Boolean).flatMap(t => {
    check((t.kind === 'read' && !t.outputs?.length) || (t.kind === 'write' && t.outputs?.length &&
      t.outputs.every(f => f.actor === t.id && f.attempt > 0 && f.attempt <= t.attempt)), '文件作者或权限不匹配')
    return t.outputs ?? []
  })
  check(outputs.length === p.files.length && p.files.every(f => outputs.some(o =>
    o.actor === f.actor && o.attempt === f.attempt && o.name === f.name && o.hash === f.hash &&
    o.before === f.before && o.bytes === f.bytes && o.kind === f.kind)), '审查与开发证据不匹配')
  check(reviewPassed(b,revision), '缺少独立审查通过记录')
  check(!b.cancelled && !b.partialStop && !b.notes.some(n => ['queued','sending','uncertain'].includes(n.status)), '已取消或存在未处理的补充指令')
  return p
}

function guard(store, b, t, revision) {
  const p = verifyRoles(store, b, t, revision)
  checkSources(t, b)
  const ws = new Workspace(store.root, t, b)
  for (const f of p.files) {
    const source = b.sources.find(s => s.name === f.name)
    if (windows && source?.mode!=null) check((source.mode&0o200)!==0,'文件为只读，未写入 · '+f.name)
    check(source && source.hash === f.before && readText(ws.base, f.name).hash === f.before, '缺少原始版本')
    ws.candidate(f)
  }
  return ws
}

function resources(t, files) {
  const root = rootOf(t)
  return [...new Set(files.flatMap(f => {
    const path = pathIn(root, f.name)
    let at = dirname(path)
    while (!info(at)) at = dirname(at)
    // The absolute key survives the creation of missing parents. Directory and
    // inode keys cover a moved path or another project rooted inside this one.
    const keys = ['path:' + folded(path), directory(at) + ':' + folded(path.slice(at.length))]
    const existing = info(path)
    if (existing) keys.push(identity(existing))
    return keys
  }))]
}

// Called inside the same transaction as command deduplication.
export function authorize(store, b, t, revision, command, method='manual') {
  check(b.state === 'approval' && !b.decision && !store.publication(b.id), '审批已结束')
  const ws=guard(store, b, t, revision)
  if(method==='ai')proveApproval(store,b,t,ws,command)
  const files = b.proposal.files.map(f => ({ ...f, stage:null, verified:false }))
  const keys = resources(t, files)
  const held = store.rows('SELECT resource FROM resource_locks').map(row => row.resource)
  for (const key of keys) {
    check(!held.some(other => key === other || (key.startsWith('path:') &&
      (key.startsWith(other + sep) || other.startsWith(key + sep)))), '其他任务正在写入同一资源')
  }
  const intent = { batch:b.id, revision, state:'pending', command, ...(method==='ai'?{method,approval:b.approver.call}:{}), files, keys, inputs:sha(JSON.stringify(b.sources)) }
  store.publishState(intent)
  for (const key of keys) store.exec('INSERT INTO resource_locks VALUES(?,?)', key, b.id)
  b.decision = { allow:true, revision, command, time:Date.now(),...(method==='ai'?{method,approval:b.approver.call}:{}) }
  b.state = 'publishing'
  store.save(b, 'authorized', { revision, command, method })
}

function stagePath(target, b, index) {
  check(/^[A-Za-z0-9_-]{1,100}$/.test(b.id), '无效的批次编号')
  return join(dirname(target), '.uniai-' + b.id + '-' + index + '.tmp')
}

function cleanup(stage, expected) {
  const current = info(stage)
  if (current && current.isFile() && identity(current) === expected) unlinkSync(stage)
}

function stageFile(stage, content, mode) {
  const fd = openSync(stage, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
  const id = identity(fstatSync(fd))
  try {
    writeFileSync(fd, content)
    if (!windows) fchmodSync(fd, mode)
    fsyncSync(fd)
    return id
  } catch (e) {
    cleanup(stage,id)
    throw e
  } finally { closeSync(fd) }
}

// Staging files are hidden by design. Open the exact inode without following
// links and verify the bytes before replacing or removing anything.
function staged(stage, id, hash, mode) {
  const fd = openSync(stage, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = fstatSync(fd)
    return stat.isFile() && stat.nlink === 1 && identity(stat) === id && stat.size <= MAX_FILE &&
      (stat.mode & 0o777) === mode && sha(readFileSync(fd)) === hash && identity(info(stage)) === id
  } finally { closeSync(fd) }
}

function inspect(t, b, row, i) {
  const root = rootOf(t)
  const target = pathIn(root, row.name, { expectedParents:row.parents })
  if (row.kind === 'dir') {
    const current = info(target)
    if (!current) return 'unchanged'
    if (current.isDirectory() && row.stage && directory(target) === row.stage) return 'verified'
    return 'conflict'
  }
  const source = b.sources.find(s => s.name === row.name)
  const stage = stagePath(target, b, i)
  const temp = info(stage)
  const current = info(target)
  // A crash may precede the durable record of a temporary file's identity.
  // Never infer ownership from its filename alone.
  if (temp && (!row.stage || identity(temp) !== row.stage)) return 'conflict'
  if (row.hash === null) {
    if (!current && row.stage === source.identity && (temp ? staged(stage,row.stage,source.hash,source.mode) : row.verified))
      return 'verified'
  } else if (row.stage && current && identity(current) === row.stage) {
    // A power loss may leave the transient second hard link in place.
    if (temp && identity(temp) === row.stage && current.nlink === 2) cleanup(stage, row.stage)
    const final = readText(root, row.name)
    if (final.identity === row.stage && final.hash === row.hash && final.mode === (source.mode ?? newFileMode)) return 'verified'
  } else if (temp && !staged(stage,row.stage,row.hash,source.mode ?? newFileMode)) {
    return 'conflict'
  }
  if (matching(readText(root, row.name), source)) return 'unchanged'
  return 'conflict'
}

function release(store, intent, b, success, message) {
  intent.state = success ? 'verified' : 'unchanged'
  store.publishState(intent)
  store.exec('DELETE FROM resource_locks WHERE batch=?', b.id)
  b.state = success ? 'closing' : 'conflict'
  b.verified = success ? { revision:intent.revision, time:Date.now(), count:intent.files.length } : null
  if (!success) b.error = message ?? '核对结果为未写入，请用当前版本重新发起任务。'
  else delete b.error
  store.save(b, intent.state, { revision:intent.revision, message:b.error })
  return b
}

function validateIntent(b, intent) {
  check(intent.batch === b.id && intent.method===b.decision?.method && intent.approval===b.decision?.approval && b.decision?.allow === true && b.decision.command === intent.command &&
    b.decision.revision === intent.revision && b.proposal.revision === intent.revision &&
    versionId(b.proposal) === intent.revision && intent.files.length > 0 &&
    versionId({...b.proposal,files:intent.files}) === intent.revision &&
    intent.inputs === sha(JSON.stringify(b.sources)), '授权清单或依据已变化')
}

function validateLocks(store, intent) {
  const held = new Set(store.rows('SELECT resource FROM resource_locks WHERE batch=?',intent.batch).map(r=>r.resource))
  check(held.size > 0 && held.size === intent.keys.length && intent.keys.every(key => held.has(key)), '资源锁已失效')
}

// Check facts on disk even when recovering after a missing receipt. Never call
// publish() here. Mixed outcomes retain locks until explicitly resolved.
export function reconcilePublication(store, batch) {
  const result = store.lock(() => {
    const b = store.batch(batch)
    const t = store.thread(b.thread)
    const intent = store.publication(batch)
    check(intent?.state === 'pending' && ['uncertain','publishing'].includes(b.state), '没有待核对的写入')
    validateIntent(b,intent)
    const states = intent.files.map((row, i) => {
      try { return inspect(t, b, row, i) } catch { return 'conflict' }
    })
    b.observed = states.map((state, i) => ({ name:intent.files[i].name, state }))
    const verified = states.every(s => s === 'verified')
    const unchanged = states.every(s => s === 'unchanged')
    if (!verified && !unchanged) {
      b.state = 'uncertain'
      b.error = '文件状态不一致，已停止写入。请核对逐项结果，系统不会重发。'
      store.save(b, 'uncertain', { observed:b.observed })
      return b
    }
    // First persist proof of a lost deletion receipt. A crash between
    // removing the parked original and releasing locks is then recoverable.
    if (verified && intent.files.some(f => f.hash === null && !f.verified)) {
      for (const f of intent.files) f.verified = true
      store.publishState(intent)
      return null
    }
    for (const [i,f] of intent.files.entries()) {
      if (verified) f.verified = true
      if (f.kind !== 'dir' && f.stage && ((verified && f.hash === null) || (unchanged && f.hash !== null))) {
        const target = pathIn(rootOf(t), f.name, {expectedParents:f.parents})
        const stage = stagePath(target,b,i)
        const source = b.sources.find(s => s.name === f.name)
        if (info(stage)) {
          check(staged(stage,f.stage,f.hash ?? source.hash,source.mode ?? newFileMode), '临时副本已变化')
          cleanup(stage,f.stage)
        }
      }
    }
    return release(store, intent, b, verified)
  })
  // One more read after the durable receipt, without replaying the write.
  return result ?? reconcilePublication(store,batch)
}

// No network, model, or user interaction occurs during publication. Claim and
// validate the current records under one lock. A losing publisher never changes
// the winner's state or releases its locks.
export function publish(store, id, { afterFile } = {}) {
  const claim = store.lock(() => {
    const b = store.batch(id)
    const intent = store.publication(id)
    if (intent?.state === 'verified') return { result:b }
    check(intent?.batch === id && intent.state === 'pending' && b.state === 'publishing' && !intent.started,
      '写入状态待核对，禁止重复执行')
    const t = store.thread(b.thread)
    let ws
    try {
      validateIntent(b,intent)
      validateLocks(store,intent)
      ws = guard(store,b,t,intent.revision)
      if(intent.method==='ai')proveApproval(store,b,t,ws,intent.command)
      check(JSON.stringify(resources(t,intent.files)) === JSON.stringify(intent.keys), '资源路径或锁已变化')
    } catch (error) {
      return { result:release(store,intent,b,false,'未写入 · ' + error.message) }
    }
    intent.started = Date.now()
    store.publishState(intent)
    return { b,t,intent,ws }
  })
  if (claim.result) return claim.result
  const { b,t,intent,ws } = claim
  const created = new Map()
  const published = new Set()
  const current = () => {
    const live = store.batch(id)
    const thread = store.thread(live.thread)
    check(live.state === 'publishing' && thread.path === t.path &&
      JSON.stringify(store.publication(id)) === JSON.stringify(intent), '写入状态已变化')
    validateIntent(live,intent)
    validateLocks(store,intent)
    verifyRoles(store,live,thread,intent.revision)
  }
  try {
    for (const [i, f] of intent.files.entries()) {
      const source = b.sources.find(s => s.name === f.name)
      const mode = source.mode ?? newFileMode
      const content = ws.candidate(f)
      if (f.kind === 'dir') {
        const {path} = store.lock(() => {
          current()
          if (i) {
            const sources = b.sources.filter(s => !published.has(s.name))
            checkSources(t,{sources},created)
            for (let j = 0; j < i; j++)
              check(inspect(t,b,intent.files[j],j) === 'verified','已写入的文件发生了外部变化')
          }
          const root = rootOf(t)
          const parents = []
          const path = pathIn(root, f.name, { makeParents:true, expectedParents:source.parents, parents, created })
          check(!info(path), '正式目标已存在')
          f.parents = parents
          f.stage = null
          store.publishState(intent)
          return {path}
        })
        store.lock(() => {
          current()
          check(!info(path), '正式目标已存在')
          mkdirSync(path, { mode: 0o755 })
          const dirId = directory(path)
          created.set(path, dirId)
          f.stage = dirId
          store.publishState(intent)
        })
        afterFile?.(f, i)
        store.lock(() => {
          current()
          check(inspect(t, b, f, i) === 'verified', '写后验证失败')
          f.verified = true
          store.publishState(intent)
        })
        published.add(f.name)
        continue
      }
      // Persist staged identity in a separate commit before the atomic move.
      const {path,stage} = store.lock(() => {
        current()
        if (i) {
          const sources = b.sources.filter(s => !published.has(s.name))
          checkSources(t,{sources},created)
          for (let j = 0; j < i; j++)
            check(inspect(t,b,intent.files[j],j) === 'verified','已写入的文件发生了外部变化')
        }
        const root = rootOf(t)
        const parents = []
        const path = pathIn(root, f.name, { makeParents:true, expectedParents:source.parents, parents, created })
        const stage = stagePath(path,b,i)
        check(!info(stage) && matching(readText(root,f.name,{expectedParents:parents}),source), '正式目标已变')
        f.parents = parents
        f.stage = f.hash === null ? source.identity : stageFile(stage,content,mode)
        store.publishState(intent)
        return {path,stage}
      })
      store.lock(() => {
        current()
        check(matching(readText(rootOf(t), f.name, {expectedParents:f.parents}), source), '正式目标已变')
        if (f.hash === null) {
          check(!info(stage), '临时路径已占用')
          renameSync(path, stage)
        } else {
          check(staged(stage,f.stage,f.hash,mode), '待提交副本已变化')
          if (source.hash === null) {
            linkSync(stage, path)
            cleanup(stage, f.stage)
          } else renameSync(stage, path)
        }
      })
      afterFile?.(f, i)
      store.lock(() => {
        current()
        check(inspect(t, b, f, i) === 'verified', '写后验证失败')
        f.verified = true
        store.publishState(intent)
      })
      if (f.hash === null) cleanup(stage, f.stage)
      published.add(f.name)
    }
    return reconcilePublication(store, id)
  } catch (e) {
    return store.lock(() => {
      const live = store.batch(id)
      if (live.state === 'publishing' && store.publication(id)?.state === 'pending') {
        live.state = 'uncertain'
        live.error = '写入结果待核对 · ' + e.message
        store.save(live, live.state, { message:live.error })
      }
      return live
    })
  }
}
