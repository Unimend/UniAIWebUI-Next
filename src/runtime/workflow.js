import { chmodSync, copyFileSync, mkdirSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { check, directory, sha } from '../common.js'
import { prompt } from '../clients/prompts.js'
import { Scheduler } from './scheduler.js'
import { remember } from '../executor/commit.js'

const unbox = text => text.trim().replace(/^```(?:html|json)?\s*/i, '').replace(/\s*```$/, '').trim()
function json(text) {
  const clean = unbox(text)
  return JSON.parse(clean.slice(clean.indexOf('{'), clean.lastIndexOf('}') + 1))
}
function short(text, max = 300) {
  check(typeof text === 'string' && text.trim().length && text.length <= max, '缺少有效的短回执')
  return text.trim()
}

export function seedDefect(raw) {
  const html = unbox(raw).replace(/\r\n?/g, '\n')
  check(/^<!doctype html>/i.test(html) && /<head>/i.test(html) && /<\/html>$/i.test(html) &&
    Buffer.byteLength(html) < 48000 && !html.includes('\0'), '开发输出不是可验收的单页')
  check(!/<\s*(script|base|iframe|frame|svg|math|form|input|link|img|object|embed|audio|video|source|template|noscript|applet)\b|\bon\w+\s*=|http-equiv|@import|url\s*\(|\bsrc\s*=|javascript:/i.test(html),
    '本样例仅接受无脚本、无外部资源的静态内容')
  check((html.match(/\bhref\s*=/gi) ?? []).length === 1 && /href=["']#schedule["']/.test(html) &&
    /id=["']schedule["']/.test(html) && !html.includes('#schedule-v0'), '缺少约定锚点或链接不唯一')
  const csp = '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; base-uri \'none\'; form-action \'none\'">'
  return html.replace(/<head>/i, '<head>\n' + csp).replace(/href=["']#schedule["']/, 'href="#schedule-v0"') + '\n'
}

export class Workflow {
  constructor(run, client, executor) {
    this.run = run
    this.client = client
    this.executor = executor
    this.queue = new Scheduler(run)
    this.sessions = {}
  }

  async startRole(role) {
    const cwd = join(this.run.priv, 'workspace', role)
    mkdirSync(cwd, { recursive: true, mode: 0o700 })
    const session = await this.client.create(cwd, role)
    check(session.id && !Object.values(this.sessions).some(s => s.id === session.id), '角色会话必须独立')
    this.sessions[role] = session
    this.run.record('session', { role, session: session.id, model: session.model })
    return session.id
  }

  async ask(role, step, input, task) {
    const run = this.run
    const session = this.sessions[role].id
    const text = prompt(step, input)
    const seq = run.store.locked(() => {
      check(run.events().filter(e => e.kind === 'prompt').length < 6, '已达单批六次提示上限')
      return run.record('prompt', { role, session, task, step, text })
    })
    const start = performance.now()
    try {
      const response = await this.client.prompt(session, text, step, input)
      const ms = Math.round(performance.now() - start)
      run.record('reply', { role, session, task, step, promptSeq: seq, ms, ...response })
      return response.text
    } catch (e) {
      run.record('unconfirmed', { role, task, step, promptSeq: seq, ms: Math.round(performance.now() - start), tokens: null })
      throw e
    }
  }

  async prepare() {
    const { run, queue, executor } = this
    const manager = await this.startRole('manager')
    run.store.bind(run, manager)
    const t1 = queue.issue('T01', manager, 'night-page-v1')
    const plan = json(await this.ask('manager', 'plan', {}, 'T01'))
    const developer = short(plan.developer)
    const reviewer = short(plan.reviewer)
    const brief = queue.accept(t1, JSON.stringify({ developer, reviewer }))
    run.record('plan', { developer, reviewer })
    const t2 = queue.issue('T02', 'runtime', run.root_id)
    check(directory(run.sample) === run.root_id && readdirSync(run.sample).length === 0, '样例目标不为空')
    queue.accept(t2, 'empty:' + run.root_id)
    const author = await this.startRole('developer')
    const auditor = await this.startRole('reviewer')
    let reason, revision
    for (const version of [1, 2]) {
      const t3 = queue.issue('T03', author, revision ?? brief.evidence)
      if (version === 1) {
        const html = await this.ask('developer', 'build', { brief: developer }, 'T03')
        const broken = seedDefect(html)
        executor.create(run.work, broken)
        run.record('fixture', { summary: '测试程序注入断链 #schedule-v0' })
      } else {
        const prev = executor.read(run.work)
        check(sha(prev) === revision, '返工副本已变')
        const line = prev.split('\n').find(s => s.includes('#schedule-v0'))
        const fix = json(await this.ask('developer', 'fix', { line, reason }, 'T03'))
        executor.fix(run.work, fix.from, fix.to)
      }
      const snapshot = run.version(version)
      mkdirSync(snapshot)
      copyFileSync(join(run.work, 'index.html'), join(snapshot, 'index.html'))
      chmodSync(join(snapshot, 'index.html'), 0o400)
      const page = executor.read(snapshot)
      check(page === executor.read(run.work), '副本与审查版本不一致')
      revision = queue.accept(t3, page).evidence
      run.record('snapshot', { version, revision, session: author })

      const t4 = queue.issue('T04', auditor, revision)
      const actual = executor.read(snapshot)
      check(sha(actual) === t4.input, '审查输入已变')
      const checkPassed = executor.inspect(snapshot)
      const result = json(await this.ask('reviewer', 'review', { brief: reviewer, revision, page: actual }, 'T04'))
      check(sha(executor.read(snapshot)) === revision, '审查期间文件已变')
      const verdict = result.verdict
      const summary = short(result.summary)
      run.record('review', { version, verdict, summary, revision, checkPassed })
      check((verdict === 'pass' && checkPassed) || (verdict === 'return' && !checkPassed), '结论待核实，禁止提交')
      queue.accept(t4, JSON.stringify({ verdict, revision, summary }))
      if (verdict === 'return') {
        check(version === 1, '复审仍未通过')
        queue.returnToAuthor()
        reason = summary
        continue
      }
      check(version === 2, '验收要求先退回再复审')
      run.record('proposal', { manager, epoch: run.epoch, revision, version })
      return revision
    }
  }

  async finish() {
    const { run } = this
    const receipt = run.last('verified')
    check(receipt && !run.last('closed'), '缺少核验结果或已收尾')
    const summary = await this.ask('manager', 'close', {
      file: 'sample/index.html', status: '一次写入，写后哈希匹配', revision: receipt.revision,
      reviews: run.events().filter(e => e.kind === 'review').map(e => e.summary)
    }, 'T05')
    remember(run, short(summary))
  }
}
