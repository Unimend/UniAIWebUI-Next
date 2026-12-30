// Sharing localhost and a port does not mean two installations own the
// same drafts or receipts. Never read, migrate or clear an unscoped key.
export function scopedStorage(storage,workspace) {
  if (typeof workspace!=='string' || !/^[a-f0-9]{32}$/.test(workspace))
    throw new Error('无法确认工作台目录，请重新打开。')
  const prefix='uniai.'+workspace+'.'
  return {
    getItem:key=>storage.getItem(prefix+key),
    removeItem:key=>storage.removeItem(prefix+key),
    setItem:(key,value)=>storage.setItem(prefix+key,value)
  }
}

// One outstanding side effect per tab. A reload may check its receipt, but
// only a new user action can call send(). Never persist the payload here.
const slot = 'uniai.pendingCommand'

// A full storage quota must not freeze the input or erase an unsent draft.
// Never evict a command receipt to make room for a draft.
export function createDrafts(storage, warn) {
  const temporary=new Map()
  return {
    getItem(key) {
      if (temporary.has(key)) return temporary.get(key)
      try { return storage.getItem(key) } catch { return null }
    },
    removeItem(key) {
      temporary.delete(key)
      try { storage.removeItem(key) } catch {}
    },
    setItem(key,value) {
      if (!value) return this.removeItem(key)
      try {
        storage.setItem(key,value)
        temporary.delete(key)
      } catch {
        if (!temporary.has(key)) warn('浏览器没有足够空间保存草稿。本条仅保存在当前页面，刷新前请先复制。')
        temporary.set(key,value)
        try { storage.removeItem(key) } catch {}
      }
    }
  }
}
const uncertain = (message = '请求结果待核对，请先查看记录。') =>
  Object.assign(new Error(message),{uncertain:true})

function serialize(body) {
  if (typeof body?.op !== 'string' || !body.op || Object.hasOwn(body,'key')) {
    throw new Error('命令格式无效')
  }
  // Send this same normalized JSON to the Runtime. Changing field order
  // must not turn a double click into a second command.
  return JSON.stringify(body, (_,value) =>
    value && typeof value === 'object' && !Array.isArray(value) ?
      Object.fromEntries(Object.keys(value).sort().map(k => [k,value[k]])) : value)
}

async function digest(json) {
  const bytes = await crypto.subtle.digest('SHA-256',new TextEncoder().encode(json))
  return Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2,'0')).join('')
}

export function createCommands({send,lookup,storage = sessionStorage}) {
  let active, checking, recent, retry

  function read() {
    try {
      const raw = storage.getItem(slot)
      if (raw === null) return null
      const record = JSON.parse(raw)
      if (typeof record?.key === 'string' && /^[a-zA-Z0-9_-]{12,96}$/.test(record.key) &&
          typeof record.fingerprint === 'string' && /^[a-f0-9]{64}$/.test(record.fingerprint)) return record
    } catch {}
    throw uncertain('无法读取本页的命令记录，请先核对任务状态。')
  }

  function clear(record) {
    // A delayed response must never erase a newer request. If storage is
    // unavailable, leave the record recoverable via another lookup.
    try { if (read()?.key === record.key) storage.removeItem(slot) } catch {}
  }

  function accepted(record,result) {
    recent = { fingerprint:record.fingerprint, result, at:performance.now() }
    retry = null
    clear(record)
    return result
  }

  function check(record) {
    if (!checking) checking = (async () => {
      let receipt
      try { receipt = await lookup(record.key) }
      catch { throw uncertain('暂时无法核对上一条请求，已保留命令编号。') }
      if (typeof receipt?.accepted !== 'boolean') throw uncertain()
      if (receipt.accepted) accepted(record,receipt.result)
      else {
        // Reuse the original key if the user explicitly retries. A late
        // first request could still reach the Runtime after this lookup.
        retry = record
        clear(record)
      }
      return {
        key:record.key, accepted:receipt.accepted, result:receipt.result,
        matchesDraft:async body => body.op==='send' && await digest(serialize(body)) === (record.draft??record.fingerprint),
        matches:async body => await digest(serialize(body)) === record.fingerprint
      }
    })().finally(() => { checking = null })
    return checking
  }

  async function recover() {
    if (active) return null
    const record = read()
    return record ? check(record) : null
  }

  async function issue(json) {
    const fingerprint = await digest(json)
    const prior = read()
    if (prior) {
      if (prior.fingerprint !== fingerprint) throw uncertain('上一条请求尚未核对，未发送新命令。')
      const receipt = await check(prior)
      if (receipt.accepted) return receipt.result
      throw Object.assign(new Error('未查到受理记录，请确认后再试。'),{known:true})
    }
    if (recent?.fingerprint === fingerprint && performance.now() - recent.at < 500) return recent.result
    const record = retry?.fingerprint === fingerprint ? retry : {key:crypto.randomUUID(),fingerprint}
    // The send fingerprint must bind the entire approved command. A second,
    // narrower digest identifies the draft after a reload, even if the
    // one-off model choice or edited handoff text is no longer in the DOM.
    const {op,thread,client,text,model,effort,handoff,attachments}=JSON.parse(json)
    if (op==='send' && (model || effort || handoff))
      record.draft=await digest(serialize({op,thread,client,text,attachments}))
    try {
      storage.setItem(slot,JSON.stringify(record))
      if (read()?.key !== record.key) throw new Error()
    } catch {
      throw new Error('无法保存命令编号，本次请求未发送。')
    }
    try {
      const result = await send({...JSON.parse(json),key:record.key})
      return accepted(record,result)
    } catch (e) {
      if (e?.known === true) {
        clear(record)
        retry = null
        throw e
      }
      throw uncertain('连接中断，待核对上一条请求的受理状态。')
    }
  }

  function command(body) {
    try {
      const json = serialize(body)
      if (active?.json === json) return active.promise
      if (active || checking) throw uncertain('正在处理上一条请求，未发送新命令。')
      const promise = issue(json).finally(() => { active = null })
      active = {json,promise}
      return promise
    } catch (e) { return Promise.reject(e) }
  }

  return {command,recover,pendingKey:() => read()?.key ?? null}
}
