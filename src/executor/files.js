import { constants, closeSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve, sep, isAbsolute } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { check, directory, ROOT, LOCAL, RUNTIME, sha, windows } from '../common.js'

export const MAX_FILE = 192 * 1024
export const identity = stat => stat.dev + '/' + stat.ino
const old = resolve(ROOT, '../UniAIWebUI')
const inside = (path, base) => folded(path) === folded(base) || folded(path).startsWith(folded(base) + sep)
const blocked = /^(?:(?:node_modules|__pycache__|vendor|DerivedData|target)$|(?:credentials?|secrets?|id_(?:rsa|ed25519)|auth|passwords?)(?:[._-]|$))/i
const secret = /(?:-----BEGIN [^-\n]*PRIVATE KEY-----|\b(?:sk-[a-zA-Z0-9_-]{25,}|ghp_[a-zA-Z0-9]{26,}|AIza[0-9A-Za-z_-]{35})\b|(?:api[_-]?key|access[_-]?token|password|secret)\s*["']?\s*[:=]\s*["'][^"'\s]{12,}["'])/i
const binary = /\.(?:png|jpe?g|webp|bmp|gif|tiff?|ico|zip|tar|gz|rar|7z|pdf|docx?|xlsx?|pptx?|app|exe|dmg|pkg|so|dylib|bin|woff2?|ttf|otf|mp[34]|wav|mov|sqlite\d*|db|pem|key|p12|mobileprovision|keystore|pfx|cer|jks|lock)$/i

// Reject NT device names, alternate streams and Win32 aliases before I/O.
export function windowsPart(part) {
  return !/[<>:"|?*\u0000-\u001f\\/]|[. ]$/.test(part) &&
    !/^(?:con|prn|aux|nul|clock\$|conin\$|conout\$|(?:com|lpt)[0-9¹²³])(?:\s*\.|$)/i.test(part)
}
function driveFolder(path) {
  check(/^[A-Za-z]:[\\/]/.test(path) && path.slice(3).split(/[\\/]/).every(windowsPart),
    '请用本机磁盘路径，不能选择共享路径或设备名称')
}

export function chooseProject(raw, practice = join(LOCAL, 'practice')) {
  check(typeof raw === 'string' && raw.isWellFormed() && raw.trim() && raw.length < 4096, '请选择一个本机工程文件夹')
  let path = raw.trim()
  if (path.startsWith('file:')) path = fileURLToPath(path)
  if (path.startsWith('~/')) path = join(homedir(), path.slice(2))
  check(isAbsolute(path) && !/[\0\n\r]/.test(path), '请输入工程文件夹的绝对路径')
  if(windows)driveFolder(path)
  let root
  try { root = realpathSync(resolve(path)) } catch { throw new Error('目录不存在或没有读取权限') }
  const demo = dirname(root) === practice && /^练习-[a-f0-9-]+$/.test(root.split(sep).pop())
  if(windows){
    driveFolder(root)
    const disk=root.slice(0,3)
    check(root.length>3 && (demo || !['Windows','ProgramData','Program Files','Program Files (x86)','Users\\Public',
      'System Volume Information','Recovery'].some(part=>inside(root,join(disk,part)))) &&
      (demo || !inside(root,join(homedir(),'AppData'))) &&
      !inside(root,join(disk,'Users','Default')), '不能选择系统目录或用户配置目录')
    check(!inside(root,dirname(LOCAL)) || demo,'不能选择工作台数据目录')
  }
  check(root !== '/' && !inside(homedir(), root) && !inside(old, root) && !inside(root, old) &&
    !inside(ROOT,root) && !inside(root,ROOT) && !inside(root,RUNTIME) && !inside(RUNTIME,root) &&
    !inside(LOCAL,root) && (!inside(root,LOCAL) || demo), '请选择独立工程，不能使用主目录、软件目录、运行组件、工作台数据或旧版工程')
  check(!['Keychains','Cookies','Safari','Accounts','Containers','Group Containers','Mail','Messages','Caches','Application Support','Preferences','Saved Application State']
    .some(part=>inside(root,join(homedir(),'Library',part)) || inside(join(homedir(),'Library',part),root)),
    '请单独选择工程，不能使用个人系统数据目录')
  check(!/^\/(?:System|bin|sbin|usr|etc|private\/etc|Library|Applications|dev|opt\/homebrew)(\/|$)/i.test(root)
    && !['/volumes','/private','/private/tmp','/private/var','/users/shared'].includes(folded(root))
    && (demo || !root.split(sep).some(p => p.startsWith('.'))), '系统或隐藏目录不能作为工程')
  return { path: root, folder: directory(root), practice: demo }
}

export function rootOf(project) {
  check(project.path && directory(project.path) === project.folder, '工程文件夹已替换或移动，请重新选择')
  return project.path
}

export function relativeName(name) {
  check(typeof name === 'string' && name.isWellFormed() && name.length > 0 && name.length <= 480 &&
    !/(?:^|\/)library\/(?:caches|application support|preferences|keychains|containers|group containers|saved application state)(?:\/|$)/i.test(name) &&
    !/[\x00-\x1f\\:\x7f]/.test(name) && name.split('/').every(part =>
      part && (!windows || windowsPart(part)) && part === part.trim() && !part.startsWith('.') && !blocked.test(part) && !binary.test(part)),
    '仅支持工程内普通文本文件，已拒绝隐藏、敏感或越界路径')
  return name
}

export const folded = name => name.normalize('NFD').toLowerCase()
export function checkPaths(paths) {
  const keys = paths.map(name => folded(relativeName(name))).sort()
  const seen = new Set()
  for (const name of keys) {
    let cursor = name
    while (cursor !== '.') {
      check(!seen.has(cursor), '同一批次存在同名、大小写冲突或嵌套文件')
      cursor = dirname(cursor)
    }
    seen.add(name)
  }
}

export function safeText(value) {
  check(typeof value === 'string' && value.isWellFormed() && Buffer.byteLength(value) <= MAX_FILE &&
    !/[\0\x01-\x08\x0e-\x1f]/.test(value), '文件须为不超过 192 KiB 的 UTF-8 文本')
  check(!secret.test(value), '该文件可能包含敏感凭据，未交给模型处理')
  return value
}

export function info(path) { return lstatSync(path, { throwIfNoEntry: false }) }

// Validate each existing component before opening. Never follow aliases,
// symlinks or hard-linked user files into a different project.
export function pathIn(root, name, { makeParents = false, parents, expectedParents, created } = {}) {
  directory(root)
  const parts = relativeName(name).split('/')
  let parent = root
  for (let i = 0; i < parts.length - 1; i++) {
    parent = join(parent, parts[i])
    const expected = expectedParents?.[i] ?? created?.get(parent)
    if (!info(parent)) {
      check(!expected, '工程子目录已移动 · ' + name)
      if (!makeParents) break
      mkdirSync(parent, { mode: 0o755 })
      created?.set(parent, directory(parent))
    }
    const current = directory(parent)
    // A missing parent can appear only when this publication created it.
    if (expectedParents) check(current === (expected ?? created?.get(parent)), '工程子目录已替换 · ' + name)
    parents?.push(current)
  }
  const path = join(root, name)
  const stat = info(path)
  if (stat) check(!stat.isSymbolicLink() && realpathSync(path) === path, '拒绝链接或路径别名')
  return path
}

export function readText(root, name, options) {
  const path = pathIn(root, name, options)
  const st = info(path)
  if (!st) return { text: null, hash: null, mode: null, identity: null }
  check(st.isFile() && st.nlink === 1 && st.size <= MAX_FILE, '拒绝多重链接、目录或过大文件')
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const opened = fstatSync(fd)
    check(opened.isFile() && identity(opened) === identity(st) && opened.nlink === 1 &&
      opened.size <= MAX_FILE, '读取时文件已变动')
    const bytes = readFileSync(fd)
    const end = fstatSync(fd)
    check(end.nlink === 1 && opened.ctimeMs === end.ctimeMs && bytes.length === end.size &&
      identity(lstatSync(path)) === identity(end), '读取时文件已变动')
    const text = bytes.toString('utf8')
    check(bytes.equals(Buffer.from(text)), '仅支持 UTF-8 文本')
    return { text: safeText(text), hash: sha(bytes), mode: end.mode & 0o777, identity: identity(end) }
  } finally { closeSync(fd) }
}

export function listFolder(project, folder = '', limit = 150) {
  const root = rootOf(project)
  const path = folder ? pathIn(root, folder) : root
  directory(path)
  return readdirSync(path, { withFileTypes: true })
    .filter(e => e.isDirectory() || e.isFile())
    .flatMap(e => {
      const name = folder ? folder + '/' + e.name : e.name
      try {
        relativeName(name)
        if (e.isFile() && info(join(root, name))?.nlink !== 1) return []
      } catch { return [] }
      return [{ name, folder: e.isDirectory() }]
    })
    .sort((a,b) => Number(b.folder) - Number(a.folder) || a.name.localeCompare(b.name, 'zh'))
    .slice(0, limit)
}

export function storeCopy(root, name, text) {
  const path = pathIn(root, name, { makeParents: true })
  writeFileSync(path, safeText(text), { mode: 0o400, flag: 'wx', flush: true })
  return path
}

export function storeDir(root, name) {
  const path = pathIn(root, name, { makeParents: true })
  check(!info(path), '候选目录路径已存在')
  mkdirSync(path, { mode: 0o755 })
  directory(path)
  return path
}
