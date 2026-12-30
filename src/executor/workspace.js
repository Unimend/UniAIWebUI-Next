import { spawnSync } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { check, directory, sha } from '../common.js'
import { checkPaths, folded, info, listFolder, pathIn, readText, relativeName, rootOf, safeText, storeCopy, storeDir } from './files.js'
import { CodexExecutor } from './codex.js'
import { checkBundle } from './build.js'
const win=process.platform==='win32'?await import('../windows/executor.js'):null
const DefaultEngine=win?.WindowsExecutor??CodexExecutor

export const DIR_HASH = sha('uniai/dir/v1')
export const versionId = p => sha(JSON.stringify([p.batch, p.number, p.inputs, p.checks, p.files.map(f =>
  [f.name, f.before, f.hash, f.actor, f.attempt, f.bytes, ...(f.kind ? [f.kind] : [])])]))

export function matching(actual, expected) {
  return actual.hash === expected.hash && actual.identity === expected.identity && actual.mode === expected.mode
}

export function checkSources(project, b, created) {
  const root = rootOf(project)
  for (const source of b.sources) {
    const now = readText(root, source.name, { expectedParents:source.parents, created })
    check(matching(now, source), '工程已有变化，请基于最新版本重新审查 · ' + source.name)
  }
}

export function editText(original, proposal) {
  if (proposal.op === 'delete') {
    check(original !== null && proposal.text == null && proposal.edits == null, '删除提案无效')
    return null
  }
  check(!proposal.op || proposal.op === 'write', '不支持该文件操作')
  if (Array.isArray(proposal.edits)) {
    check(original !== null && proposal.edits.length > 0 && proposal.edits.length <= 100 && proposal.text == null, '缺少局部修复依据')
    let text = original
    for (const { from, to } of proposal.edits) {
      check(typeof from === 'string' && from && typeof to === 'string' &&
        text.indexOf(from) >= 0 && text.lastIndexOf(from) === text.indexOf(from), '替换片段不存在或不唯一')
      text = safeText(text.replace(from, () => to))
    }
    return text
  }
  return safeText(proposal.text)
}

function create(root, ...parts) {
  let path = root
  directory(root)
  for (const part of parts) {
    check(typeof part === 'string' && /^[A-Za-z0-9_-]{1,100}$/.test(part), '无效的副本目录编号')
    path = join(path, part)
    if (!info(path)) mkdirSync(path, { mode: 0o700 })
    directory(path)
  }
  return path
}

// A sparse copy captures only the files a task actually needs. No project
// history, private config or environment is copied into a model workspace.
export class Workspace {
  // Only for displaying a stored revision. Never recreate missing directories
  // or depend on the existence of the live project for an archived diff.
  static openRevision(root, batch) {
    check(/^[a-zA-Z0-9_-]{1,100}$/.test(batch.id) && batch.proposal?.batch===batch.id &&
      versionId(batch.proposal)===batch.proposal.revision, '存档批次或版本不符')
    const ws = Object.create(Workspace.prototype)
    ws.b = batch
    ws.root = join(root,'artifacts',batch.id)
    ws.base = join(ws.root,'base')
    for (const path of [root,join(root,'artifacts'),ws.root,ws.base,ws.revision(batch.proposal.number)]) directory(path)
    return ws
  }
  constructor(root, project, batch, Engine = DefaultEngine) {
    this.project = project
    this.b = batch
    this.root = create(root, 'artifacts', batch.id)
    this.base = create(this.root, 'base')
    this.Engine = Engine
  }
  get engine() {
    this._engine ??= new this.Engine(this.root)
    return this._engine
  }
  revision(number) { return join(this.root, 'review-' + Number(number)) }
  outputDir(actor, attempt, make = false) {
    check(typeof actor === 'string' && /^[A-Za-z0-9_-]{1,40}$/.test(actor) && Number.isSafeInteger(attempt) && attempt > 0, '无效助手编号')
    const id = 'task-' + sha(actor) + '-' + attempt
    return make ? create(this.root, id, 'copy') : join(this.root, id, 'copy')
  }
  source(name) {
    relativeName(name)
    let s = this.b.sources.find(f => f.name === name)
    if (!s) {
      check(this.b.sources.length < 128, '本批读取文件较多，请缩小工作范围')
      checkPaths([...this.b.sources.map(f => f.name), name])
      const parents = []
      const { text, ...version } = readText(rootOf(this.project), name, { parents })
      s = { name, ...version, parents }
      if (text !== null) storeCopy(this.base, name, text)
      this.b.sources.push(s)
    }
    const cached = readText(this.base, name)
    check(cached.hash === s.hash, '原始副本已改变')
    return cached.text
  }
  authors() { return this.b.author ? [this.b.author,...this.b.tasks] : this.b.tasks }
  read(name, task) {
    if (task?.kind === 'review') {
      const item = this.b.proposal.files.find(f => f.name === name)
      if (item?.kind === 'dir') throw new Error('该候选路径是目录，不是文件 · ' + name)
      if (item) return this.candidate(item, true)
    }
    const owners = new Set([task?.id, ...(task?.ancestors ?? [])])
    // The manager can inspect every adopted, completed output. Assistants
    // only see their own copy and explicitly named dependencies.
    const manager = !task || task.id==='manager'
    const prior = this.authors().filter(t => owners.has(t.id) || manager && (t.id==='manager' || t.status==='done')).flatMap(t => t.outputs ?? []).find(f => f.name === name)
      ?? task?.managerInputs?.find(f=>f.name===name)
    if (prior?.kind === 'dir') throw new Error('该候选路径是目录，不是文件 · ' + name)
    if (!prior) return this.source(name)
    const data = readText(this.outputDir(prior.actor, prior.attempt), name)
    check(data.hash === prior.hash, '上游副本已变化')
    return data.text
  }
  list(dir) { return listFolder(this.project, dir) }

  apply(task, patches) {
    check(task.kind === 'write' && this.project.permission === 'confirm', '该角色或工程只读')
    check(Array.isArray(patches) && patches.length > 0 && patches.length <= 32, '需要有效的文件提案')
    for (const patch of patches) {
      relativeName(patch.path)
      if (patch.op === 'mkdir') check(patch.text == null && patch.edits == null, '新建目录提案无效')
    }
    const outputs = [...(task.outputs ?? [])]
    const allFolded = [...patches.map(p => folded(p.path)), ...outputs.map(f => folded(f.name))]
    const effective = patches.filter(patch => {
      if (patch.op !== 'mkdir') return true
      const fp = folded(patch.path)
      return !allFolded.some(other => other.startsWith(fp + '/'))
    })
    check(effective.length || outputs.length, '该任务没有产生可提交的变化')
    checkPaths(effective.map(p => p.path))
    const dir = this.outputDir(task.id, task.attempt, true)
    for (const patch of effective) {
      const name = relativeName(patch.path)
      const fp = folded(name)
      const other = this.authors().find(t => t.id !== task.id && t.outputs?.some(f => folded(f.name) === fp))
      check(!other, '两个助手修改了同一文件，请指定唯一作者 · ' + name)
      if (patch.op === 'mkdir') {
        const existing = info(pathIn(rootOf(this.project), name))
        if (existing?.isDirectory()) continue
        check(!existing, '同名文件已存在，无法新建目录 · ' + name)
        this.source(name)
        const index = outputs.findIndex(f => f.name === name)
        if (index !== -1 && outputs[index].kind === 'dir') continue
        if (index !== -1) outputs.splice(index, 1)
        if (this.engine.materializeDir) this.engine.materializeDir(dir, name)
        else storeDir(dir, name)
        outputs.push({ name, kind: 'dir', actor: task.id, attempt: task.attempt, before: null, hash: DIR_HASH, bytes: 0 })
        continue
      }
      for (let i = outputs.length - 1; i >= 0; i--) {
        const item = outputs[i]
        if (item.kind !== 'dir') continue
        const dfp = folded(item.name)
        if (!fp.startsWith(dfp + '/')) continue
        outputs.splice(i, 1)
        const referenced = this.authors().some(t => t.id !== task.id && t.outputs?.some(f => folded(f.name) === dfp)) ||
          outputs.some(f => folded(f.name) === dfp)
        if (!referenced) {
          const srcIdx = this.b.sources.findIndex(s => folded(s.name) === dfp && s.hash === null)
          if (srcIdx !== -1) this.b.sources.splice(srcIdx, 1)
        }
      }
      const original = this.source(name)
      const previous = this.read(name, task)
      const result = editText(previous, patch)
      const index = outputs.findIndex(f => f.name === name)
      if (index !== -1 && previous === result) continue
      if (index !== -1) outputs.splice(index, 1)
      if (original === result) continue
      const applied = result === null
        ? this.engine.materializeDelete?.(dir,name,previous)
        : this.engine.materialize(dir,name,result,previous)
      outputs.push({ name, actor: task.id, attempt: task.attempt, before: original === null ? null : sha(original),
        ...(applied?.patch ? {patch:applied.patch,patchReason:applied.reason} : {}),
        hash: result === null ? null : sha(result), bytes: Buffer.byteLength(result ?? '') })
    }
    check(outputs.length, '该任务没有产生可提交的变化')
    task.outputs = outputs
  }

  // Old fixed plans opt into the full suite. A manager supplies its own
  // choice of quality checks. File identity and copy integrity are universal.
  async freeze(signal,quality=true) {
    checkSources(this.project, this.b)
    const files = this.authors().flatMap(t => t.outputs ?? []).sort((a,b) => a.name.localeCompare(b.name))
    check(files.length && files.length <= 64 && files.reduce((n,f) => n + f.bytes, 0) <= 1024 * 1024,
      '提案为空或超出单批文本限额')
    checkPaths(files.map(f => f.name))
    const number = Math.max(this.b.proposal?.number ?? 0,this.b.lastRevision ?? 0) + 1
    this.b.lastRevision = number
    const dir = create(this.root, 'review-' + number)
    const checks = []
    for (const f of files) {
      signal?.throwIfAborted()
      const inspect=quality===true || Array.isArray(quality) && quality.includes(f.name)
      const patch = f.patch ? ' · Codex ' + f.patch + (f.patchReason ? '（' + f.patchReason + '）' : '') : ''
      if (f.kind === 'dir') {
        directory(pathIn(this.outputDir(f.actor, f.attempt), f.name))
        storeDir(dir, f.name)
        directory(pathIn(dir, f.name))
        checks.push({ name:f.name, ok:true, detail:'空目录路径已核对',
          ...(quality===true?{}:{integrityOnly:true}) })
        continue
      }
      if (f.hash === null) {
        check(readText(this.outputDir(f.actor,f.attempt),f.name).text===null,'删除副本出现了目标文件')
        checks.push({ name:f.name, ok:true, detail:'删除前版本已保留' + patch,
          ...(quality===true?{}:{integrityOnly:true}) })
        continue
      }
      const from = this.outputDir(f.actor, f.attempt)
      const content = this.engine.readCandidate(from, f.name)
      check(sha(content) === f.hash, '开发回执与副本不一致')
      storeCopy(dir, f.name, content)
      check(readText(dir,f.name).hash===f.hash,'冻结副本与开发回执不一致')
      if (!inspect) {
        checks.push({name:f.name,ok:true,integrityOnly:true,detail:'副本与回执一致 · 未请求静态检查'+patch})
        continue
      }
      try {
        const detail=await this.engine.checkSyntax(dir, f.name,signal)
        checks.push({ name:f.name, ok:true, detail:detail + patch,
          ...(this.engine.commandName ? {via:this.engine.commandName} : {}) })
      } catch (e) {
        signal?.throwIfAborted()
        // Only a diagnosed content problem can justify a return to the author.
        // A broken check service must not trigger more subscription calls.
        if (!e.invalidContent) throw e
        checks.push({ name:f.name, ok:false, detail:e.message.replaceAll(dir, '.').slice(0,500) })
      }
      check(readText(dir,f.name).hash===f.hash,'检查期间候选副本已改变')
    }
    if (quality===true) await checkBundle(this.engine,dir,files,this.b.sources,checks,signal)
    else for (const row of checks) row.items=[{kind:row.integrityOnly?'integrity':'syntax',ok:row.ok,detail:row.detail}]
    // The reviewer may inspect additional sources. Bind the exact prefix
    // known at freeze time and validate the full set again before commit.
    checkSources(this.project,this.b)
    const inputs = { count:this.b.sources.length, digest:sha(JSON.stringify(this.b.sources)) }
    const proposal = { batch: this.b.id, number, files, checks, inputs }
    proposal.revision = versionId(proposal)
    this.b.proposal = proposal
    return proposal
  }
  async reviewFiles(signal) {
    const p=this.b.proposal
    check(p && p.batch===this.b.id && p.revision===versionId(p),'待审版本不符')
    const dir=this.revision(p.number)
    const fileEntries = p.files.filter(f => f.kind !== 'dir')
    const files=await this.engine.readRevision(dir,fileEntries,signal)
    signal?.throwIfAborted()
    for (const f of p.files) {
      if (f.kind === 'dir') {
        check(f.hash === DIR_HASH && f.bytes === 0 && Boolean(directory(pathIn(dir, f.name))),
          '审查目录与版本不符 · ' + f.name)
        files.set(f.name, null)
      }
    }
    check(files instanceof Map && files.size===p.files.length && this.b.proposal===p &&
      p.revision===versionId(p),'审查文件或版本不完整')
    for (const f of p.files) {
      const text=files.get(f.name)
      if (f.kind === 'dir') {
        check(text===null && f.hash===DIR_HASH && f.bytes===0 && Boolean(directory(pathIn(dir,f.name))),
          '审查目录已改变 · '+f.name)
        continue
      }
      check(f.hash===null ? text===null : typeof text==='string' && sha(text)===f.hash &&
        Buffer.byteLength(text)===f.bytes,'审查材料与版本不符 · '+f.name)
      check(readText(dir,f.name).hash===f.hash,'审查副本已改变 · '+f.name)
    }
    checkSources(this.project,this.b)
    return files
  }
  candidate(item, sandbox = false) {
    const dir = this.revision(this.b.proposal.number)
    if (item.kind === 'dir') {
      directory(pathIn(dir, item.name))
      return null
    }
    if (item.hash === null) {
      check(readText(dir,item.name).text===null,'待删文件在审查副本中重新出现 · '+item.name)
      return null
    }
    const data = sandbox ? this.engine.readCandidate(dir, item.name) : readText(dir, item.name).text
    check(data !== null && sha(data) === item.hash, '候选版本已改变 · ' + item.name)
    return data
  }
  diff(item) {
    const name = item.name
    const before = readText(this.base, name)
    check(before.hash === item.before, '原始版本已改变')
    if (item.kind === 'dir') {
      this.candidate(item)
      return '新建空目录 · ' + name
    }
    const after=this.candidate(item)
    if(win)return win.portableDiff(name,before.text,after)
    const args = ['-u', '-L', item.before ? 'a/' + name : '/dev/null', '-L', item.hash ? 'b/' + name : '/dev/null',
      item.before ? pathIn(this.base, name) : '/dev/null',
      item.hash ? pathIn(this.revision(this.b.proposal.number), name) : '/dev/null']
    const result = spawnSync('/usr/bin/diff', args, {
      encoding:'utf8', timeout:5000, maxBuffer:1024 * 1024, env:{ PATH:'/usr/bin:/bin', LC_ALL:'C' }
    })
    check(result.status === 0 || result.status === 1, '无法比较文件版本')
    return result.stdout || (item.hash ? '新建空文件' : '删除空文件')
  }
}
