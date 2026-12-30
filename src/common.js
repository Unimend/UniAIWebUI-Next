import { createHash } from 'node:crypto'
import { dirname,join,isAbsolute } from 'node:path'
import { fileURLToPath } from 'node:url'
import { lstatSync, realpathSync, readFileSync } from 'node:fs'

export const ROOT = fileURLToPath(new URL('../', import.meta.url)).slice(0, -1)
// Siblings within one installation. Browser, model, cwd and environment
// cannot nominate a different data root or executable.
export const INSTALL = dirname(ROOT)
export const RUNTIME = join(INSTALL,'UniAI-Runtime')
export const windows=process.platform==='win32'
// The Windows desktop launcher provisions an owner-only NTFS directory using
// the user's known LocalApplicationData folder, separate from all app upgrades.
function dataRoot() {
  if (!windows) return join(INSTALL,'UniAI-Data')
  const base=process.env.LOCALAPPDATA
  check(base && isAbsolute(base) && /^[A-Za-z]:[\\/]/.test(base),'缺少本机用户数据目录')
  // Offline imports (tests, source packaging) only calculate a path. They
  // must not open the desktop's real profile or enumerate its ancestors.
  // The actual desktop and its front process always resolve the known
  // folder, and installation checks verify each directory before use.
  const profile=process.env.UNIAI_DESKTOP==='1'?realpathSync.native(base):base
  return join(profile,'UniAIWebUI-Next','UniAI-Data')
}
export const LOCAL = dataRoot()
export const DESK = join(LOCAL,'database')
export const ARCHIVE = join(LOCAL,'projects')
export const HISTORY = join(LOCAL,'history')
export const sha = text => createHash('sha256').update(text).digest('hex')
export function check(condition, message) {
  if (!condition) throw new Error(message)
}

// POSIX ownership and permission bits are not NTFS ACLs. Windows checks its
// DACL in the launcher before opening the ledger and rejects links at each level.
export function owned(stat,mask=0o077) {
  if (windows) return !stat.isSymbolicLink()
  if (typeof stat.uid==='bigint') return stat.uid===BigInt(process.getuid()) && !(stat.mode&BigInt(mask))
  return stat.uid===process.getuid() && !(stat.mode&mask)
}

export function file(path) {
  const stat = lstatSync(path)
  check(stat.isFile() && stat.size <= 65536 && realpathSync(path) === path, '文件类型或路径异常')
  return readFileSync(path, 'utf8')
}

export function directory(path) {
  const stat = lstatSync(path)
  check(stat.isDirectory() && realpathSync(path) === path, '禁止替换目录或使用符号链接')
  return stat.dev + '/' + stat.ino
}
