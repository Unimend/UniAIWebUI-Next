// Fetch keeps the same Origin and custom header checks as /api. Only the
// state response advances the page's cursor. SSE IDs are high-water marks.
async function notifications(response,notify,heartbeat) {
  if (!response.ok || !response.headers.get('content-type')?.startsWith('text/event-stream')) throw new Error('订阅不可用')
  const reader = response.body.getReader()
  const decoder = new TextDecoder('utf-8',{fatal:true})
  let tail = ''
  try {
    while (true) {
      const {done,value} = await reader.read()
      if (done) return
      const frames = (tail + decoder.decode(value,{stream:true})).split('\n\n')
      tail = frames.pop()
      if (tail.length > 80) throw new Error('订阅数据无效')
      for (const frame of frames) {
        heartbeat()
        if (frame === ': alive') continue
        const match = /^id: (\d{1,16})\ndata: \1$/.exec(frame)
        if (!match || !Number.isSafeInteger(Number(match[1]))) throw new Error('订阅编号无效')
        notify(Number(match[1]))
      }
    }
  } finally { reader.releaseLock() }
}

export function startLive({workspace,cursor,refresh,active = () => false,pending = () => false,recover = () => {},
  window:win = globalThis.window,document:doc = globalThis.document}) {
  let paused = false, stream, connected = false, errors = 0, target = -1
  let syncing = false, checking = false, poll, retry, timer, snapshot = false, requested = false
  const cadence = () => doc.hidden ? 1000 : 60

  function schedule(delay = 0) {
    if (!paused && !syncing && timer == null) timer = win.setTimeout(sync,delay)
  }
  async function sync() {
    timer = null
    if (paused || (!requested && !snapshot && cursor() >= target)) return
    syncing = true
    const before = cursor(), force = snapshot
    requested = snapshot = false
    try { await refresh(force) } catch { /* The next tick retries a read only. */ }
    syncing = false
    if (force && before === cursor() && target < before) snapshot = true
    // A single response can cover only 500 journal events. Keep draining
    // in order, backing off if a concurrent selection or failure won.
    if (requested || snapshot || cursor() < target) {
      const progress = cursor() - before
      schedule(progress === 0 ? 400 : progress >= 500 ? 0 : cadence())
    }
  }
  function tick(initial = false) {
    if (paused) return
    if (!connected && (!initial || cursor() < 0)) { requested = true; schedule() }
    if (!checking) {
      checking = true
      Promise.resolve().then(() => {
        if (!paused && pending()) return recover()
      }).catch(() => {}).finally(() => { checking = false })
    }
    const delay = doc.hidden ? 2500 : !connected && active() ? 300 : 1400
    poll = win.setTimeout(tick,delay)
  }

  async function connect() {
    if (paused || stream) return
    win.clearTimeout(retry)
    const controller = stream = new AbortController()
    let timeout
    const watch = (ms = 40000) => {
      win.clearTimeout(timeout)
      timeout = win.setTimeout(() => controller.abort(),ms)
    }
    watch(10000)
    try {
      const res = await win.fetch('/events',{method:'POST',mode:'same-origin',cache:'no-store',body:'{}',
        headers:{Accept:'text/event-stream','Content-Type':'application/json','X-UniAI-Desk':'2','X-UniAI-Workspace':workspace},
        signal:controller.signal})
      await notifications(res,n => {
        if (stream !== controller) return
        if (!connected) {
          connected = true
          // There is nothing to replay when a restarted server reports the
          // exact same ID. Recheck the snapshot (e.g. changed availability).
          if (n < cursor() || (errors && n === cursor())) snapshot = true
          errors = 0
          target = n
        } else target = Math.max(target,n)
        if (requested || snapshot || target > cursor()) schedule(cadence())
      },watch)
    } catch { /* Poll until the next successful subscription. */ }
    finally {
      win.clearTimeout(timeout)
      controller.abort()
      if (stream === controller) {
        stream = undefined
        connected = false
        requested = true
        schedule()
        retry = win.setTimeout(connect,Math.min(15000,1500 * 2 ** Math.min(errors++,4)))
      }
    }
  }

  function wake() {
    if (doc.hidden || paused) return
    connect()
    requested = true
    schedule()
  }
  function pause() {
    paused = true
    for (const id of [poll,retry,timer]) win.clearTimeout(id)
    timer = null
    stream?.abort()
    stream = undefined
    connected = false
  }
  function resume() {
    if (!paused) return
    paused = false
    connect()
    tick()
  }
  doc.addEventListener('visibilitychange',wake)
  win.addEventListener('online',wake)
  win.addEventListener('pagehide',pause)
  win.addEventListener('pageshow',resume)
  connect()
  tick(true)
  return () => {
    pause()
    doc.removeEventListener('visibilitychange',wake)
    win.removeEventListener('online',wake)
    win.removeEventListener('pagehide',pause)
    win.removeEventListener('pageshow',resume)
  }
}
