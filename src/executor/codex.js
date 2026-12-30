import { spawnSync } from 'node:child_process'
import { closeSync, constants, existsSync, fchmodSync, fstatSync, ftruncateSync, mkdirSync, mkdtempSync,
  openSync, writeFileSync, writeSync, readFileSync, readdirSync, linkSync, unlinkSync, rmSync } from 'node:fs'
import { join, sep } from 'node:path'
import { check, directory, file } from '../common.js'
import { identity, info, MAX_FILE, pathIn, relativeName, safeText, readText } from './files.js'
import { managedCodex,codexVersion } from '../managed-codex.js'
import { initWorker,checkWorker,configureWorker,configureRules } from './codex-home.js'
import { checkedCommand, readRevision } from './command.js'
import { buildArgs, inspectBuild } from './build.js'

// Check the executable only. Subscription sign-in is a provider concern.
export function executorStatus(platform=process.platform) {
  if(platform==='win32' && process.platform==='win32')return {available:true,version:'0.4.0-win-preview.2',desktop:true,
    detail:'Windows · 在独立副本中运行脚本，优先使用兼容的 Codex MXC，也支持 Windows AppContainer。无需 GPT 登录。'}
  try {
    check(platform==='darwin','工程执行器需要 macOS。')
    managedCodex()
    return {available:true,version:codexVersion,detail:'UniAI-Runtime · Codex CLI '+codexVersion+'。工程检查与修改使用隔离执行器，无需 GPT 登录。'}
  } catch (error) {
    return {available:false,detail:error.message+' 暂停工程修改，仍可问答和只读查阅。'}
  }
}

const cat = '/bin/cat'
const touch = '/usr/bin/touch'
const xml = '/usr/bin/xmllint'
const patchMode = '--codex-run-as-apply-patch'
const quote = JSON.stringify

function lineText(text) {
  const canonical = safeText(text).replaceAll('\r\n','\n')
  check(!canonical.includes('\r'), '不支持单独的 CR 换行')
  return canonical
}

// Find one contiguous hunk, growing around ambiguous lines (or an insertion)
// until the old block occurs exactly once. Prefix every line, even context,
// with +/- so that file contents can never introduce patch directives.
function updateBlock(before, after) {
  const lines = s => s === '' ? [] : s.replace(/\n$/,'').split('\n')
  const old = lines(before), next = lines(after)
  let start = 0, a = old.length, b = next.length
  while (start < a && start < b && old[start] === next[start]) start++
  while (a > start && b > start && old[a-1] === next[b-1]) { a--; b-- }
  const haystack = '\n' + old.join('\n') + '\n'
  for (let radius = 0; ; radius = radius ? radius * 2 : 1) {
    const left = Math.max(0,start-radius)
    const right = Math.min(old.length,a+radius)
    const remove = old.slice(left,right)
    if (old.length && !remove.length) continue
    const needle = '\n' + remove.join('\n') + '\n'
    if (haystack.indexOf(needle,haystack.indexOf(needle)+1) !== -1) continue
    return {remove,add:next.slice(left,b+(right-a))}
  }
}

function destination(engine,dir,name) {
  const parents = []
  const path = pathIn(dir,name,{parents})
  check(!info(path), '候选路径已经存在')
  check(directory(engine.base)===engine.baseId && dir.startsWith(engine.base+sep) &&
    dir!==engine.home && !dir.startsWith(engine.home+sep) && directory(engine.home)===engine.homeId,
    '仅允许在当前批次的隔离副本准备变更')
  return {dir,name,parents,id:directory(dir)}
}

// The patch process receives a private, initially empty directory per file.
// A second output, including an unexpected hidden file, invalidates the job.
function checkTree(root,name,deleted) {
  let dir = root
  for (const part of name.split('/')) {
    directory(dir)
    const items = readdirSync(dir)
    if (deleted && !items.length) return
    check(items.length===1 && items[0].normalize('NFC')===part.normalize('NFC'), '补丁产生了额外文件')
    dir = join(dir,part)
  }
  check(!deleted, '删除补丁未移除目标')
}

// Codex's line protocol may insert or omit a terminal LF and normalize CRLF.
// Permit only these differences. Preserve the patched inode and seal it before
// installing it in the assistant's output tree.
function sealPatch(path,text) {
  const fd = openSync(path,constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const st = fstatSync(fd)
    check(st.isFile() && st.nlink===1 && st.size<=MAX_FILE*2+1, '补丁输出类型或大小异常')
    const bytes = readFileSync(fd)
    const raw = bytes.toString('utf8')
    const actual = raw.replaceAll('\r\n','\n'), expected = text.replaceAll('\r\n','\n')
    check(bytes.equals(Buffer.from(raw)) && (actual===expected ||
      (!expected.endsWith('\n') && actual===expected+'\n') ||
      (expected.endsWith('\n') && actual+'\n'===expected)), '补丁与候选内容不一致')
    if (raw!==text) {
      ftruncateSync(fd,0)
      // readFileSync advanced the descriptor. Write the corrected bytes at 0.
      const restored = Buffer.from(text)
      for (let offset=0; offset<restored.length;) {
        const n = writeSync(fd,restored,offset,restored.length-offset,offset)
        check(n>0,'无法恢复换行格式')
        offset+=n
      }
    }
    fchmodSync(fd,0o400)
    return identity(st)
  } finally { closeSync(fd) }
}

// Each instance has an empty home. The only commands exposed to the runtime
// have fixed argv shapes. No shell, model-controlled paths or raw patches.
export class CodexExecutor {
  readerName='Codex · fs/readFile'
  commandName='Codex · command/exec'
  constructor(base) {
    this.base = base
    this.baseId = directory(base)
    this.cli = managedCodex()
    initWorker(this)
    const allow = [[cat, '--'], [cat, 'index.html'], [xml, '--html', '--nonet', '--xpath'],
      [this.cli, patchMode], [process.execPath, '--check', '--'],[this.cli,'app-server','--stdio'],buildArgs]
    configureRules(this, allow.map(pattern => 'prefix_rule(pattern=' + quote(pattern) + ', decision="allow")').join('\n') +
      '\nprefix_rule(pattern=["/bin/sh"], decision="forbidden")\n')
    this.version = this.#call(['--version']).trim()
    check(this.version==='codex-cli '+codexVersion,'Next 自带的 Codex 程序版本检查失败')
  }

  #call(args, cwd = this.home) {
    checkWorker(this)
    const res = spawnSync(this.cli, args, { cwd, env: this.env, encoding: 'utf8', timeout: 15000, maxBuffer: 1024 * 1024 })
    if (res.error) throw res.error
    check(res.status === 0, (res.stderr || 'Codex 执行失败').trim().slice(0, 500))
    return res.stdout
  }

  #decision(argv) {
    return JSON.parse(this.#call(['execpolicy', 'check', '-r', this.rules, '--', ...argv])).decision
  }

  #sandbox(cwd, write, argv) {
    directory(cwd)
    const config = ['[permissions.job.filesystem]', '":minimal" = "read"',
      quote(cwd) + ' = ' + quote(write ? 'write' : 'read'),
      ...(write ? [quote(this.cli) + ' = "read"'] : []),
      ...(argv[0] === process.execPath ? [quote(process.execPath) + ' = "read"',
        '"/System/Library/OpenSSL" = "read"'] : []),
      '[permissions.job.network]', 'enabled = false', ''].join('\n')
    configureWorker(this,[config])
    return this.#call(['sandbox', '-P', 'job', '--', ...argv], cwd)
  }

  #run(dir, write, argv) {
    check(this.#decision(argv) === 'allow', 'Exec Policy 拒绝执行')
    return this.#sandbox(dir, write, argv)
  }

  #apply(target, method, body, previous, text) {
    const {dir,name,parents,id} = target
    const work = mkdtempSync(join(this.home,'patch-'))
    const workId = directory(work)
    try {
      if (previous!==null) {
        const seed = pathIn(work,name,{makeParents:true})
        writeFileSync(seed,previous,{flag:'wx',mode:0o600,flush:true})
        check(this.readCandidate(work,name)===previous,'旧文副本与待修改版本不一致')
      }
      const patch = ['*** Begin Patch','*** '+method+': '+name,...body,'*** End Patch'].join('\n')
      this.#run(work,true,[this.cli,patchMode,patch])
      check(directory(work)===workId && directory(dir)===id,'补丁执行期间副本目录已变')
      checkTree(work,name,text===null)
      if (text===null) {
        check(!info(pathIn(work,name)) && !info(pathIn(dir,name,{expectedParents:parents})), '删除副本未核验')
        return
      }
      const source = pathIn(work,name)
      const patched = sealPatch(source,text)
      check(this.readCandidate(work,name)===text, '补丁回读不匹配')
      const out = pathIn(dir,name,{makeParents:true,expectedParents:parents,created:new Map()})
      // Exclusive install: never replace an earlier output or existing link.
      linkSync(source,out)
      unlinkSync(source)
      const final = readText(dir,name)
      check(final.identity===patched && final.mode===0o400 && final.text===text, '候选文件回读不匹配')
    } finally {
      if (directory(work)===workId) rmSync(work,{recursive:true,force:true})
    }
  }

  materialize(dir, name, text, previous = null) {
    const next = lineText(text)
    const before = previous===null ? null : lineText(previous)
    const target = destination(this,dir,name)
    if (before!==null && before.replace(/\n$/,'')!==next.replace(/\n$/,'')) {
      const {remove,add} = updateBlock(before,next)
      const body = ['@@',...remove.map(line=>'-'+line),...add.map(line=>'+'+line)]
      this.#apply(target,'Update File',body,previous,text)
      return {patch:'Update File',removed:remove.length,added:add.length}
    }
    const body = next.replace(/\n$/,'').split('\n').map(line=>'+'+line)
    this.#apply(target,'Add File',body,null,text)
    return before===null ? {patch:'Add File'} :
      {patch:'Add File',reason:'行内容相同，行补丁无法表达换行格式差异'}
  }

  materializeDelete(dir, name, previous) {
    safeText(previous)
    const target = destination(this,dir,name)
    this.#apply(target,'Delete File',[],previous,null)
    return {patch:'Delete File'}
  }

  readCandidate(dir, name) {
    const expected = readText(dir, name).text
    check(expected !== null, '缺少审查文件')
    const actual = this.#run(dir, false, [cat, '--', './' + relativeName(name)])
    check(actual === expected, '文件版本已变化')
    return actual
  }

  async readRevision(dir, files, signal) {
    check(this.#decision([this.cli,'app-server','--stdio']) === 'allow', 'Exec Policy 拒绝审查读取')
    return readRevision(this,dir,files,signal)
  }

  async checkBuild(dir,files,signal,sources=[]) {
    signal?.throwIfAborted()
    check(this.#decision(buildArgs)==='allow','Exec Policy 拒绝构建检查')
    return inspectBuild(this,dir,files,signal,sources,(work,signal)=>checkedCommand(this,work,buildArgs,signal))
  }

  async checkSyntax(dir, name, signal) {
    const execute = argv => {
      signal?.throwIfAborted()
      check(this.#decision(argv) === 'allow', 'Exec Policy 拒绝执行')
      return checkedCommand(this,dir,argv,signal)
    }
    const expected = readText(dir,name)
    check(expected.text !== null, '缺少检查文件')
    const content = await execute([cat,'--','./'+relativeName(name)])
    check(content === expected.text, '检查时文件版本发生变化')
    if (/\.json$/i.test(name)) {
      try { JSON.parse(content.replace(/^\uFEFF/, '')) }
      catch (error) { throw Object.assign(error,{invalidContent:true}) }
      return 'JSON 格式'
    }
    if (/\.[cm]?js$/i.test(name)) {
      await execute([process.execPath, '--check', '--', './' + name])
      return 'JavaScript 语法'
    }
    if (/\.html?$/i.test(name)) {
      const result = await execute([xml, '--html', '--nonet', '--xpath', 'boolean(//body | //head)', './' + name])
      check(['true','false'].includes(result.trim()),'HTML 检查没有返回明确结论')
      if (result.trim() === 'false') throw Object.assign(new Error('未能解析 HTML'),{invalidContent:true})
      return 'HTML 结构'
    }
    return '文本回读'
  }

  read(dir) {
    const expected = file(join(dir, 'index.html'))
    const actual = this.#run(dir, false, [cat, 'index.html'])
    check(actual === expected, '只读检查时版本发生变化')
    return actual
  }

  inspect(dir) {
    const xpath = 'count(//a[@href="#schedule"]) = 1 and count(//*[@id="schedule"]) = 1 and count(//h1) = 1'
    return this.#run(dir, false, [xml, '--html', '--nonet', '--xpath', xpath, 'index.html']).trim() === 'true'
  }

  create(dir, text) {
    check(!existsSync(join(dir, 'index.html')), '开发副本必须为空')
    check(!/[\r\0]/.test(text) && text.endsWith('\n'), '补丁格式错误')
    const body = text.slice(0, -1).split('\n').map(line => '+' + line).join('\n')
    this.#run(dir, true, [this.cli, patchMode, '*** Begin Patch\n*** Add File: index.html\n' + body + '\n*** End Patch'])
    check(this.read(dir) === text, '补丁内容与预期不符')
  }

  fix(dir, before, after) {
    const prev = this.read(dir)
    check(prev.split(before).length === 2 && before === '#schedule-v0' && after === '#schedule', '只允许修复锚点')
    const oldLine = prev.split('\n').find(line => line.includes(before))
    const newLine = oldLine.replace(before, after)
    const patch = ['*** Begin Patch', '*** Update File: index.html', '@@', '-' + oldLine, '+' + newLine, '*** End Patch'].join('\n')
    this.#run(dir, true, [this.cli, patchMode, patch])
    check(this.read(dir) === prev.replace(before, after), '局部补丁超出授权范围')
  }

  probe() {
    const dir = join(this.home, 'work')
    const canary = join(this.home, 'adjacent')
    mkdirSync(dir)
    writeFileSync(canary, 'private')
    const page = '<html><body><h1>验收</h1><a href="#schedule-v0">go</a><div id="schedule"></div></body></html>\n'
    this.create(dir, page)
    check(!this.inspect(dir), '缺陷未检出')
    this.fix(dir, '#schedule-v0', '#schedule')
    check(this.inspect(dir), '有效网页检查失败')
    check(this.#decision(['/bin/sh']) === 'forbidden' && !this.#decision([touch]), '规则匹配错误')
    // Deliberately bypass the allowlist only for these synthetic negative tests.
    const denied = (write, command) => {
      try { this.#sandbox(dir, write, command) } catch (e) {
        if (/Operation not permitted|Permission denied/.test(e.message) && !e.message.includes('sandbox_apply')) return
        throw e
      }
      throw new Error('沙箱未拒绝越界操作')
    }
    denied(false, [touch, 'readonly'])
    denied(true, [touch, '../outside'])
    for (const write of [false, true]) denied(write, [cat, '../adjacent'])
    check(!existsSync(join(this.config, 'auth.json')), '测试配置不应包含登录凭据')
    return { version: this.version, login: false, policy: 'allow/forbidden/unmatched', patch: 'create + update',
      command: 'cat + xmllint', sandbox: 'reader write denied, sibling read/write denied' }
  }
}
