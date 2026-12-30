import {localMemory,localLookup} from './local-memory.js'
import {inputCount} from '../desk/input.js'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { check } from '../common.js'

// A deterministic local exercise, with the same dispatch and T05 gates as
// native sessions. It is never a silent fallback for a failed subscription.
const escape = text => text.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;')
const titleOf = text => text.match(/[「“《"]([^」”》"\n]{1,70})[」”》"]/)?.[1] ??
  text.match(/(?:改成|改为|名为|标题为|标题是|标题叫)\s*([^，。！\n]{1,60})/)?.[1]?.trim()
const nameOf = text => text.match(/(?:^|[\s「“"])([\p{L}\p{N}\p{M}_./-]+\.(?:md|txt|html?|css|js|json))(?=$|[\s」”"，。:：,]|的?内容|写入)/iu)?.[1]
// Keep a file's literal text out of the offline manager's memory examples
// and other intent matching. Only parse the directive AFTER the file name.
function textFile(request) {
  const prefix=request.match(/^\s*(?:请帮我|请|帮我|再)?\s*(?:新建|创建|写入|修改|更新|在|向|往|给|把|将)\s*(?:文件\s+)?[「“"]?/u)?.[0]
  if (!prefix) return
  const rest=request.slice(prefix.length)
  const path=nameOf(rest)
  if (!path || !rest.startsWith(path)) return
  const tail=rest.slice(path.length).replace(/^[」”"]?\s*[,，]?\s*/u,'')
  const literal=tail.match(/^(?:(?:的?内容(?:为|是|改为|改成)?|写入|改为|改成)\s*[:：]?|[:：])\s*([\s\S]*)$/u)
  if (!literal && !/写入|新建|创建/u.test(prefix)) return
  if (!literal && /网页|页面/u.test(tail)) return
  const raw=(literal?.[1]??'').trimEnd()
  const content=raw.match(/^(?:「([\s\S]*)」|“([\s\S]*)”|"([\s\S]*)")$/u)?.slice(1).find(value=>value!==undefined)??raw
  return {path,content}
}
const task = (id, role, kind, brief, paths = [], depends = []) => ({ id, role, kind, brief, paths, depends })
const taskPlan = (summary, tasks) => ({ action:'plan', summary, tasks, review:{ role:'质量审查', brief:'检查指定修订的文件、页面结构和需求。' } })

function plan(data) {
  const { request, listing, permission } = data
  const file=textFile(request)
  if (file) {
    if (permission!=='confirm') return '此工程目前只读。可以先查看文件，或在项目权限里选择「逐次审批」。'
    if (!file.content.trim()) return '请指定文本内容，例如「新建 memo.txt 内容为 今天的记录」。'
    const text=file.content.endsWith('\n')?file.content:file.content+'\n'
    return {action:'work',summary:'按指定内容更新文本。',files:[{path:file.path,text}],submit:true}
  }
  const response=localMemory(data)
  if (response) return response
  const hasPage = listing?.some(e => e.name === 'index.html')
  const path = nameOf(request.replace(/^(列出|查看|读取|检查|分析)/,''))
  if (/^(你好|嗨|在吗|hello|hi)[？?！!\s。]*$/i.test(request)) return '你好，我是这个项目的管家。当前在离线演练模式，可以查看工程，或先在副本上做一个页面。'
  const fact = request.match(/^(?:请|帮我)?记住[：:，, ]*(.{1,900})$/s)?.[1]?.trim()
  if (fact) return {action:'answer',answer:'已记下这个项目的约定。',memory:'用户约定 · ' + fact}
  if (/上次|记忆|刚才|上轮/.test(request) && !/改名|修改|改成|改为|更名|创建|新建|写入|做一个/.test(request)) {
    if (!data.facts) return {action:'inspect',memory:true}
    const memory = data.facts.toReversed()
    return memory.length ? '最近的项目记忆\n' + memory.slice(-3).map(m => m.text).join('\n') : '这个项目还没有已确认的变更。'
  }
  if (/慢速|并行检查|并行分析|分工检查/.test(request)) {
    return taskPlan('我会并行检查文件与页面，再根据两份回执整理结果。', [
      task('inventory','目录分析','read','检查可用文件'),
      task('content','内容核查','read','核对页面标题', hasPage ? ['index.html'] : []),
      task('summary','结果整理','read','汇总两项结论', [], ['inventory','content'])])
  }
  if (/^(列出|查看|读取|检查|分析|有那些|有哪些)|文件列表|工程概览/.test(request)) {
    if (path) return taskPlan('我会只读检查 ' + path + '。', [task('read','文件检查','read','读取并汇报内容',[path])])
    const names = listing.map(e => e.name + (e.folder ? '/' : ''))
    return names.length ? '当前工程的可见文件和目录\n' + names.join('\n') : '当前工程没有可见的普通文本文件。'
  }
  if (permission !== 'confirm' && /做|写|新建|创建|修改|改成|改为/.test(request)) return '此工程目前只读。可以先查看文件，或在项目权限里选择「逐次审批」。'
  if (/标题|改名|改成|改为|更名/.test(request) && hasPage) {
    if (!data.files) return {action:'inspect',files:['index.html']}
    const review=/独立审查/.test(request) && !/不(?:要|用|必)独立审查/.test(request)
    return {action:'work',check:true,...renamePage(data.files[0],data.latest??request),
      ...(review?{review:{role:'质量审查',brief:'核对标题和页面结构'}}:{submit:true})}
  }
  if (/网页|单页|首页|落地页|页面|网站/.test(request)) {
    if (hasPage) return '项目已有 index.html。离线模式可以用“把标题改为「新的标题」”做局部修改。'
    return taskPlan('我会先整理内容，再制作静态网页并交给独立助手审查。', [
      task('copy','内容策划','read','提取页面主题'),
      task('page','前端开发','write','创建自适应静态页面',['index.html'],['copy'])])
  }
  return '这是本机离线演练，可以试试“查看工程文件”“并行检查工程”或“创建一个名为「山间小屋」的网页”。还可以说“给出一个配色方案”，再说“以后统一按这个方案做”。'
}

export function localPage(title) {
  const name = escape(title)
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${name}</title>
<style>
*{box-sizing:border-box}
body{margin:0;background:#f1eee3;color:#202b25;font:16px/1.65 system-ui,sans-serif}
main{width:min(1160px,90vw);margin:auto}
header,footer{display:flex;justify-content:space-between;padding:26px 0;font-size:13px;letter-spacing:.08em}
section{display:grid;grid-template-columns:1fr 1fr;align-items:center;gap:6%;padding:6% 0;border-block:1px solid #23372755}
h1{font:clamp(42px,6.4vw,88px)/1.18 Georgia,"Songti SC",serif;letter-spacing:-.05em;overflow-wrap:anywhere;margin:22px 0}
small{font:12px monospace;letter-spacing:.13em}
p{max-width:26em;color:#526054;line-height:1.9}
.land{aspect-ratio:4/5;overflow:hidden;position:relative;background:radial-gradient(circle at 63% 35%,#ffe9b5 0 12%,transparent 12.2%),linear-gradient(#769fac,#efd7ad 56%,#80948c);border-radius:48% 48% 4px 4px}
.land:before,.land:after{position:absolute;content:"";inset:0;background:linear-gradient(160deg,#abbb9d,#204c49);clip-path:polygon(0 53%,24% 38%,53% 62%,80% 43%,100% 54%,100% 100%,0 100%)}
.land:after{background:linear-gradient(150deg,#659380,#113f35);clip-path:polygon(0 62%,40% 84%,100% 54%,100% 100%,0 100%)}
@media(max-width:680px){section{grid-template-columns:1fr;gap:24px}.land{aspect-ratio:1/1}header,footer{font-size:11px}}
</style>
</head>
<body>
<main>
<header><strong>野外手记</strong><span>FIELD NOTES　/　01</span></header>
<section>
<div><small>01　/　自然与日常</small>
<h1>${name}</h1>
<p>沿着山路走到风停的地方。留一段时间，听树梢轻响，看远处的雾慢慢散开。</p></div>
<div class="land" role="img" aria-label="层叠的山和日落"></div>
</section>
<footer><span>清晨 · 山野</span><span>01　—　01</span></footer>
</main>
</body>
</html>` + '\n'
}

function renamePage({path,text},instruction) {
  const label=titleOf(instruction)
  check(label, '请指定新标题，例如「把标题改为 晚风」')
  const matches = [text?.match(/<title[^>]*>.*?<\/title>/is),text?.match(/<h1\b[^>]*>.*?<\/h1>/is)].filter(Boolean)
  check(matches.length, '没有找到可修改的标题')
  return {summary:'将标题更新为「'+label+'」，保留原有布局。',files:[{path,edits:matches.map(([from])=>
    ({from,to:from.replace(/>.*?</s,()=> '>'+escape(label)+'<') }))}]}
}

function scripted(step, data, notes) {
  const extra = [data.fix, ...(data.notes ?? []), ...notes].reverse().find(x => x && titleOf(x))
  const instruction = extra ?? (data.brief && titleOf(data.brief) ? data.brief : data.request) ?? ''
  const label = titleOf(instruction) || '山间小屋'
  if (step === 'chat') return '离线演练已收到你的消息。独立对话不会访问项目文件，也不会调用订阅。'
  if (step === 'inspect' && localLookup(data)) return localLookup(data)
  if (step === 'manager') {
    const result = plan({...data,latest:extra})
    if (extra && result?.tasks) {
      for (const job of result.tasks) {
        if (job.paths.includes('index.html') || job.id === 'copy') job.brief += '，标题为「' + label + '」'
      }
    }
    return result
  }
  if (step === 'decide') {
    if (data.review?.verdict==='pass' && data.review.revision===data.revision && !data.notes?.length)
      return {action:'work',summary:'标题修改已经独立核对，提交审批。',submit:true}
    return {action:'answer',answer:'这次没有写入工程。'+(data.reason??'请核对候选变更。')}
  }
  if (step === 'amend') {
    const owner = data.receipts.find(r => r.outputs.includes('index.html'))
    if (!owner || !extra) return { action:'stop' }
    return { action:'return', authors:[owner.id], summary:'把标题改为「' + label + '」' }
  }
  if (step === 'read') {
    const input = data.files?.[0]
    const heading = input?.text?.match(/<h1[^>]*>(.*?)<\/h1>/is)?.[1]
    const file=data.id==='read' && !heading && typeof input?.text==='string'
    let summary = data.id === 'copy' ? '页面主题为「' + label + '」，使用自然风格和响应式布局。' :
      data.id === 'summary' ? data.upstream.map(u => u.summary).join(' ') :
      data.id === 'inventory' ? '当前目录有 ' + data.listing.length + ' 个可见条目。' :
      heading ? '当前主标题为「' + heading + '」。' :
      file ? '已读取 '+input.path+'，共 '+inputCount(input.text)+' 个字符。'+(input.text?'点击「文件检查」可查看完整原文。':'文件为空。') :
      input?.text!=null?'未找到主标题。':'未找到指定页面。'
    if (notes.length) summary += ' 已收到补充。'
    // List excerpts are rendered by the common receipt path. A requested
    // file is available as evidence, never silently clipped in the summary.
    return {summary,...(file && input.text?{details:input.text}:{})}
  }
  if (step === 'write') {
    const { path, text } = data.files[0]
    if (text && extra) return renamePage({path,text},instruction)
    return { summary:'已完成「' + label + '」页面副本。', files:[{ path, text:localPage(label) }] }
  }
  if (step === 'review') {
    const failed = data.checks.filter(c => !c.ok)
    return { verdict:failed.length ? 'return':'pass', summary:failed.length ? failed[0].detail :
      '已核对指定版本，' + data.files.length + ' 个文件的程序检查均通过。', authors:[] }
  }
  if (step === 'close') {
    if (!data.verified) return { answer:data.receipts.at(-1)?.summary ?? '只读检查完成。', memory:'' }
    const description = data.own?.length ? data.description : data.receipts.map(r => r.summary).join(' ').slice(0,280)
    const files = data.files.join('、')
    const topic = '已核验文件 · ' + files
    if (!data.delegated && !data.facts) return {action:'inspect',memory:topic.slice(0,256).toWellFormed()}
    const prior = data.facts?.find(m=>m.topic===topic)
    const text=files+' 已核验。'+description
    const memory=prior&&prior.source!=='manager'?{action:'unchanged'}:
      {action:prior?'replace':'add',kind:'fact',topic,text,...(prior?{target:prior.version}:{})}
    return {receipt:data.delivery.receipt,answer:'已写入并核验 '+files+'。'+description,memory}
  }
  throw new Error('本机演练不支持这项操作')
}

// Demonstrate boundaries and cost accounting without pretending a model
// produced a semantic abstract or simply truncating a conversation.
function offlineStage(prompt) {
  const [head,payload]=prompt.split('\n新增材料\n')
  const prior=JSON.parse(head.split('\n').at(-1))
  const material=JSON.parse(payload)
  const turns=[...material.matchAll(/〔第 (\d+) 轮〕/g)].map(m=>m[1])
  const requests=[...material.matchAll(/\n用户\n([^\n]+)/g)].map(m=>m[1])
  const kinds=[['页面',/网页|页面|首页/],['文件',/文件|目录/],['审查',/审核|审查/],['记忆',/记住|约定|决定/]]
  const topics=kinds.filter(([,words])=>requests.some(v=>words.test(v)) || words.test(prior)).map(([name])=>name)
  const from=prior.match(/起始轮 (\d+)/)?.[1]??turns[0]
  const to=turns.at(-1)??prior.match(/结束轮 (\d+)/)?.[1]
  return '离线演练 · 规则归类，无法替代模型归纳。起始轮 '+(from??'片段')+'，结束轮 '+(to??'片段')+
    '。主题涉及'+(topics.join('、')||'一般问答')+'。请依据原文核实具体决定。'
}

export class LocalSession {
  constructor(previous, latency = 1) {
    this.id = previous?.id ?? 'local-' + randomUUID()
    this.model = '本机规则'
    this.latency = latency
  }
  canSteer() { return Boolean(this.notes) }
  async steer(text) {
    check(this.notes, '当前回合已结束')
    this.notes.push(text)
  }
  async ask(_input, { onText, signal, step, data }) {
    this.notes = []
    try {
      const slow = /慢速/.test(data.request ?? '') && ['read','write'].includes(step)
      await delay(this.latency * (slow ? 4000 : 420), null, { signal })
      // The offline manager follows the same explicit lookup protocol as
      // other clients. This continuation lives for one inspect response.
      const pending=this.pendingLookup
      this.pendingLookup=undefined
      if (step==='inspect' && pending) {
        step=pending.step
        if (pending.previous) {
          const prior=data.record
          data={...pending.data,decisionBasis:prior && !prior.next?{record:prior.id,quote:prior.text}:null}
        } else data={...pending.data,facts:data.memory,files:data.files??pending.data.files,notes:[...(pending.data.notes??[]),...(data.notes??[])]}
      }
      const result = step==='stage-summary'?offlineStage(_input):scripted(step, data, this.notes)
      if (result?.action==='inspect' && (result.memory || result.record==='previous' || result.files))
        this.pendingLookup={step,data,previous:result.record==='previous'}
      const text = typeof result === 'string' ? result : JSON.stringify(result)
      for (let i = 1; i <= 8; i++) {
        signal.throwIfAborted()
        if (i === 1) this.notes = null
        onText(text.slice(0, Math.ceil(text.length * i / 8)))
        if (this.latency) await delay(60 * this.latency, null, { signal })
      }
      return { text, tokens:null, cached:null, input:null, output:null }
    } finally { this.notes = null }
  }
  close() {}
}
