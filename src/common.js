import { createHash } from 'node:crypto'
import { dirname,join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { lstatSync, realpathSync, readFileSync } from 'node:fs'

export const ROOT = fileURLToPath(new URL('../', import.meta.url)).slice(0, -1)
// Siblings within one installation. Browser, model, cwd and environment
// cannot nominate a different data root or executable.
export const INSTALL = dirname(ROOT)
export const RUNTIME = join(INSTALL,'UniAI-Runtime')
export const LOCAL = join(INSTALL,'UniAI-Data')
export const DESK = join(LOCAL,'database')
export const ARCHIVE = join(LOCAL,'projects')
export const HISTORY = join(LOCAL,'history')
export const sha = text => createHash('sha256').update(text).digest('hex')
export function check(condition, message) {
  if (!condition) throw new Error(message)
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
