import { check } from '../common.js'

// Aligned with codex-rs/protocol/src/user_input.rs in rust-v0.180.0-alpha.5.1.
// Rust str::chars counts Unicode scalars, not UTF-16 code units or UTF-8 bytes.
export const MAX_USER_INPUT_TEXT_CHARS = 1 << 20
export function inputCount(text) {
  if (!/[\uD800-\uDBFF]/.test(text)) return text.length
  let count=0
  for (const _ of text) count++
  return count
}

export function messageText(text,attachmentCount=0) {
  if(attachmentCount && typeof text==='string' && !text.trim())return '请查看这次发送的附件。'
  check(typeof text==='string' && text.trim(),'请输入消息')
  check(text.isWellFormed() && !text.includes('\0'),'消息中有无法完整保存的字符，请检查原文')
  const n=inputCount(text)
  check(n<=MAX_USER_INPUT_TEXT_CHARS,'消息过长，最多 '+MAX_USER_INPUT_TEXT_CHARS+' 个字符，当前 '+n+' 个。请分段发送。')
  return text
}

export function checkNativeInput(text) {
  if (text.length<=MAX_USER_INPUT_TEXT_CHARS) return
  check(inputCount(text)<=MAX_USER_INPUT_TEXT_CHARS,
    '加入本轮任务资料后超出 Codex 单条输入上限，尚未发送本次提示。请拆分消息或减少引用。')
}
