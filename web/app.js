const $ = selector => document.querySelector(selector)
const names = { manager: '项目管家', developer: '开发助手', reviewer: '审查助手' }
const steps = { plan: '派单', build: '开发', review: '审查', fix: '修复', close: '收尾' }
const clock = time => new Date(time).toLocaleTimeString('zh-CN', { hour12: false })
const duration = ms => ms < 1000 ? ms + ' ms' : (ms / 1000).toFixed(1) + ' s'
const number = n => n == null ? '未知' : n.toLocaleString('zh-CN')
let current, runs = [], events = [], selectedVersion, activeRole
const last = kind => events.findLast(e => e.kind === kind)
const logged = kind => events.filter(e => e.kind === kind)
function node(tag, text, cls) {
  const n = document.createElement(tag)
  if (text != null) n.textContent = text
  if (cls) n.className = cls
  return n
}
function details(role) {
  activeRole = role
  const session = logged('session').find(e => e.role === role)
  $('#roleName').textContent = names[role]
  const list = $('#details')
  list.replaceChildren(node('pre', session.model + ' · ' + session.session))
  for (const p of logged('prompt').filter(e => e.role === role)) {
    const r = events.find(e => e.promptSeq === p.seq)
    const block = node('details')
    const usage = !r ? '等待回执' : duration(r.ms) + ' · ' + number(r.tokens) + ' Token'
    block.append(node('summary', [p.task, steps[p.step], usage].join('　')))
    block.append(node('pre', '任务单\n' + p.text), node('pre', '回执\n' + (r?.text ?? '待核实')))
    if (r?.usage) block.append(node('pre', JSON.stringify(r.usage, null, 2)))
    list.append(block)
  }
  if (!$('dialog').open) $('dialog').showModal()
}
function roles() {
  const root = $('#roles')
  root.replaceChildren()
  for (const session of logged('session')) {
    const role = session.role
    const replies = logged('reply').filter(e => e.role === role)
    const row = node('button', null, 'grid person')
    const who = node('span', null, 'who')
    const title = node('span', names[role])
    title.append(node('small', session.model))
    const symbol = { manager:'◈', developer:'‹›', reviewer:'✓' }[role]
    who.append(node('span', symbol, 'avatar ' + role), title)
    const tokens = !replies.length || replies.some(e => e.tokens == null) ? null : replies.reduce((n, e) => n + e.tokens, 0)
    const ms = replies.reduce((n, e) => n + e.ms, 0)
    row.append(who, node('span', replies.length), node('span', number(tokens)), node('span', replies.length ? duration(ms) : '—'))
    row.onclick = () => details(role)
    root.append(row)
  }
  const replies = logged('reply')
  const total = key => replies.reduce((sum, r) => sum + r[key], 0)
  const known = replies.length && replies.every(e => Number.isSafeInteger(e.tokens))
  const footer = node('div', null, 'grid total')
  footer.append(node('span','合计'), node('span',replies.length), node('span', known ? number(total('tokens')) : '未知'),
    node('span',replies.length ? duration(total('ms')) : '—'))
  $('#totals').replaceChildren(footer)
  const meta = []
  if (known && replies.every(r => Number.isSafeInteger(r.usage?.cachedReadTokens))) {
    const cached = replies.reduce((sum, r) => sum + r.usage.cachedReadTokens, 0)
    meta.push('含缓存读取 ' + number(cached) + ' Token')
  }
  if (last('decision') && last('proposal')) {
    const approval = last('decision').time - last('proposal').time
    meta.push(last('started').mode === 'offline' ? '模拟审批' : '另等审批 ' + duration(approval))
  }
  $('#wait').textContent = meta.join('　·　')
  if ($('dialog').open) details(activeRole)
}
function history() {
  const root = $('#history')
  root.replaceChildren()
  const add = (e, label, note, color = '') => {
    const item = node('div', null, 'item')
    const content = node('div')
    content.append(node('b', label))
    if (note) content.append(node('p', note))
    item.append(node('span', null, 'dot ' + color), content, node('span', clock(e.time), 'time'))
    root.append(item)
  }
  for (const e of events) {
    switch (e.kind) {
      case 'probe': add(e, '执行器自检通过', e.version + ' · 独立空白配置'); break
      case 'plan': add(e, 'T01　管家派单', e.developer); break
      case 'accepted': if (e.task === 'T02') add(e, 'T02　确认独立样例目录为空'); break
      case 'fixture': add(e, '故障注入', e.summary, 'warn'); break
      case 'snapshot': add(e, e.version === 1 ? 'T03　开发副本就绪' : 'T03　原作者局部修复', 'v' + e.version + ' · ' + e.revision.slice(0,12)); break
      case 'review': {
        const ok = e.verdict === 'pass' && e.checkPassed
        const outcome = ok ? '通过' : e.verdict === 'return' ? '退回' : '待核实'
        add(e, 'T04　' + (e.version === 2 ? '复审' : '审查') + outcome, e.summary, ok ? 'good' : 'warn')
        break
      }
      case 'decision': add(e, (last('started').mode === 'offline' ? '模拟审批　' : '') + (e.allow ? '已授权样例写入' : '已拒绝写入'), e.scope); break
      case 'verified': add(e, 'T05　' + (e.recovered ? '中断后核验通过' : '一次写入，核验通过'), 'sample/index.html', 'good'); break
      case 'closed': add(e, '管家已更新项目记忆', 'STATE.md', 'good'); break
      case 'blocked': add(e, '任务暂停', e.summary, 'warn'); break
    }
  }
}
function preview() {
  const options = logged('snapshot').map(e => ({ key:String(e.version), name:e.version === 1 ? '初稿' : '修复版', hash:e.revision }))
  if (last('verified')) options.push({ key:'page', name:'正式样例', hash:last('verified').revision })
  const selected = options.find(o => o.key === selectedVersion) ?? options.at(-1)
  $('#tabs').replaceChildren()
  for (const o of options) {
    const btn = node('button', o.name)
    btn.setAttribute('aria-pressed', String(o.key === selected.key))
    btn.onclick = () => { selectedVersion = o.key; preview() }
    $('#tabs').append(btn)
  }
  const frame = $('iframe')
  frame.hidden = $('#open').hidden = !selected
  $('#empty').hidden = Boolean(selected)
  $('#hash').textContent = selected ? 'SHA-256　' + selected.hash.slice(0, 16) + '…' : ''
  if (selected) {
    const url = '/runs/' + current + '/' + selected.key
    if (frame.getAttribute('src') !== url) frame.src = url
    $('#open').href = url
  } else frame.removeAttribute('src')
}
function render() {
  const run = runs.find(r => r.id === current)
  const live = run.mode === 'gemini'
  $('#source').textContent = (live ? 'Antigravity ACP' : '离线模拟') + '　/　' + current.slice(0,8)
  const status = last('closed') ? '已交付' : last('blocked') ? '待核实' : last('verified') ? '已核验 · 待收尾' :
    last('intent') ? '待核对写入' : last('decision')?.allow === false ? '审批拒绝' : last('proposal') ? '待授权' :
      last('prompt') ? names[last('prompt').role] + ' · ' + steps[last('prompt').step] : '启动中'
  $('#status').textContent = status
  $('#status').classList.toggle('ok', Boolean(last('closed')))
  $('#elapsed').textContent = '批次经过 ' + duration((events.at(-1)?.time ?? run.started) - run.started)
  $('#count').textContent = logged('prompt').length + ' 次' + (live ? '提示' : '模拟提示')
  roles()
  history()
  preview()
  $('#memory').replaceChildren()
  if (last('closed')) $('#memory').append(node('h2','项目记忆'), node('p',last('closed').summary))
}
async function get(url) {
  const res = await fetch(url)
  if (!res.ok) throw new Error('无法读取')
  return res.json()
}
let busy = false
async function refresh() {
  if (busy) return
  busy = true
  try {
    const data = await get('/runs')
    if (data[0]?.id !== runs[0]?.id) {
      runs = data
      const options = runs.map(r => new Option((r.mode === 'gemini' ? 'Gemini' : '离线') + ' · ' + clock(r.started) + ' · ' + r.id.slice(0,6), r.id))
      $('#runs').replaceChildren(...options)
      $('#runs').value = current || runs[0].id
    }
    const id = $('#runs').value
    if (id) {
      const newEvents = await get('/runs/' + id + '/events?after=' + (current === id ? events.at(-1)?.seq ?? 0 : 0))
      if (current !== id) {
        events = []
        selectedVersion = undefined
        $('dialog').close()
        current = id
      }
      if (newEvents.length) { events.push(...newEvents); render() }
    } else $('#status').textContent = '暂无任务'
    $('#health').textContent = '本机只读'
    $('#health').classList.add('ready')
  } catch {
    $('#health').textContent = '重连中'
    $('#health').classList.remove('ready')
  } finally { busy = false }
}
$('#runs').onchange = refresh
$('#close').onclick = () => $('dialog').close()
refresh()
setInterval(refresh, 1800)
