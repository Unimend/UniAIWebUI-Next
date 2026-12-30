// Pure renderer for a sandboxed srcdoc. Never hand untrusted HTML to a DOM
// parser (some parsers fetch resources even from detached documents).
const fileLimit = 192 * 1024
const head = '<meta charset="utf-8"><meta http-equiv="Content-Security-Policy" ' +
  'content="default-src \'none\'; script-src \'none\'; style-src \'unsafe-inline\'; img-src \'none\'; ' +
  'font-src \'none\'; connect-src \'none\'; object-src \'none\'; frame-src \'none\'; ' +
  'base-uri \'none\'; form-action \'none\'">' +
  '<meta name="referrer" content="no-referrer"><meta name="viewport" content="width=device-width,initial-scale=1">'
const unavailable = '<!doctype html><html><head>' + head + '</head><body>内容过大或格式不支持，已停止静态预览。</body></html>'
const set = values => new Set(values.split(' '))
const elements = set('main section article header footer aside nav address div span p h1 h2 h3 h4 h5 h6 hgroup a button img ' +
  'figure figcaption hr br wbr pre code blockquote cite q small mark s del ins sub sup abbr strong em i b u time kbd samp ' +
  'ol ul li dl dt dd table caption colgroup col thead tbody tfoot tr th td details summary')
const empty = set('br hr wbr img col')
const skip = set('script title iframe object applet svg math template noscript textarea select xmp noembed noframes audio video')
const attrs = set('id class lang dir title role aria-label aria-hidden alt hidden open start reversed scope')
const funcs = set('rgb rgba hsl hsla hwb lab lch oklab oklch color color-mix light-dark ' +
  'linear-gradient radial-gradient conic-gradient repeating-linear-gradient repeating-radial-gradient repeating-conic-gradient ' +
  'var calc min max clamp repeat minmax fit-content translate translatex translatey translatez translate3d ' +
  'rotate rotatex rotatey rotatez rotate3d scale scalex scaley scalez scale3d matrix matrix3d skew skewx skewy ' +
  'perspective polygon circle ellipse inset cubic-bezier steps')
const media = /^[\w\s():,.%/+ -]{1,240}$/
const unsafeFunction = /(?:url|src|image(?:-set)?|element|paint|expression|attr|cross-fade)\s*\(/i

// Resolve virtual names only. No URL base, filesystem lookup, fetch or
// fallback to other revisions. Ambiguous candidates are omitted.
function validName(name) {
  return typeof name === 'string' && name.length <= 480 && name.isWellFormed() &&
    !/[\x00-\x1f\x7f\\:?#]/.test(name) && name.split('/').every(p => p && p.trim() === p && !p.startsWith('.'))
}
function relativeFile(page, href) {
  if (!validName(page) || !href || href.length > 1500) return
  const parts = page.split('/').slice(0,-1)
  for (const part of href.trim().split(/[?#]/,1)[0].split('/')) {
    if (part === '.') continue
    if (part === '..') {
      if (!parts.pop()) return
    } else {
      let decoded
      try { decoded = decodeURIComponent(part) } catch { return }
      if (!validName(decoded) || decoded.includes('/')) return
      parts.push(decoded)
    }
  }
  return parts.join('/')
}

function declaration(raw) {
  const split = raw.indexOf(':')
  if (split < 1 || raw.length > 4096) return ''
  const key = raw.slice(0,split).trim()
  const value = raw.slice(split+1).trim()
  if (!/^(?:--|-?[a-zA-Z])[\w-]{0,70}$/.test(key) ||
    /^(?:behavior|-moz-binding|animation(?:-.+)?|transition(?:-.+)?)$/i.test(key) ||
    !/^[\p{L}\p{N}\s.#(),%/'"_!\[\]*+~-]+$/u.test(value) || unsafeFunction.test(value) ||
    /\/\/|\/\*|\*\/|repeat\(\s*\d{4}/i.test(value)) return ''
  // No CSS escapes, interpolation via attr(), or resource-bearing functions
  // (including image-set, which accepts bare quoted URLs).
  let depth = 0
  for (const token of value.matchAll(/[\w-]+|[()]/g)) {
    const word = token[0]
    if (word === '(') depth++
    else if (word === ')') depth--
    else if (value[token.index + word.length] === '(' && !funcs.has(word.toLowerCase())) return ''
    if (depth < 0 || depth > 16) return ''
  }
  return depth === 0 ? key + ':' + value + ';' : ''
}

function staticCSS(raw, inline = false, scope) {
  // Remove comments before examining tokens, including split function names.
  let cursor = 0
  const parts = []
  for (;;) {
    const start = raw.indexOf('/*',cursor)
    if (start < 0) break
    const end = raw.indexOf('*/',start+2)
    if (end < 0 || parts.length >= 2048) return ''
    parts.push(raw.slice(cursor,start))
    cursor = end + 2
  }
  parts.push(raw.slice(cursor))
  const tokens = parts.join('').split(/([{};])/)
  if (tokens.length > 24000) return ''
  const stack = [inline ? 'declarations' : 'rules']
  const out = []
  for (let i = 0; i < tokens.length; i+=2) {
    const text = tokens[i].trim()
    const end = tokens[i+1]
    const mode = stack.at(-1)
    if (end === '{') {
      if (inline || stack.length >= 12) return ''
      let child = null
      if (mode === 'rules' && text.length <= 1024 && !unsafeFunction.test(text) && !/:has\s*\(/i.test(text)) {
        if (/^@media(?=\s|\()/i.test(text) && media.test(text.slice(6))) child = 'rules'
        else if (/^[\p{L}\p{N}\s.*#:()'"\[\]=,_+>~|%-]+$/u.test(text)) child = 'declarations'
      }
      stack.push(child)
      if (child) out.push(child==='declarations' && scope ? scope(text) : text,'{')
    } else {
      if (mode === 'declarations' && text) out.push(declaration(text))
      if (end === '}') {
        if (stack.length === 1) return ''
        if (stack.pop()) out.push('}')
      }
    }
  }
  return stack.length === 1 ? out.join('') : ''
}

const escapeText = text => text.replaceAll('<','&lt;').replaceAll('>','&gt;')
const quote = value => escapeText(value.replaceAll('&','&amp;')).replaceAll('"','&quot;')
function attributes(raw) {
  const found = new Map()
  for (const item of raw.matchAll(/([^\s"'=\/<>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'<>]+)))?/g)) {
    const key = item[1].toLowerCase()
    if (found.size >= 40 || found.has(key)) continue
    const value = item[2] ?? item[3] ?? item[4] ?? ''
    found.set(key,value.replaceAll('&quot;','"').replaceAll('&#39;',"'").replaceAll('&amp;','&'))
  }
  return found
}
function visibleAttributes(fields) {
  let result = ''
  for (let [key,value] of fields) {
    if (key === 'style') value = staticCSS(value,true)
    else if (/^(?:colspan|rowspan)$/.test(key)) {
      if (!/^\d{1,2}$/.test(value)) continue
    } else if (/^(?:width|height)$/.test(key)) {
      if (!/^\d{1,4}%?$/.test(value)) continue
    } else if (!attrs.has(key) && !/^data-[a-z0-9_-]{1,48}$/.test(key)) continue
    result += ' ' + key + '="' + quote(value) + '"'
  }
  return result
}

// Only regenerate ordinary HTML elements and known attributes. No raw tag,
// event, navigation target or document-supplied policy is passed through.
function catalog(files, extensions) {
  const candidates = new Map()
  if (Array.isArray(files) && files.length <= 64) {
    for (const f of files) {
      if (!validName(f?.name) || !extensions.test(f.name)) continue
      candidates.set(f.name,candidates.has(f.name) ? null : f)
    }
  }
  return candidates
}

function parseDocument(name,text,candidates,ui) {
  if (typeof text !== 'string' || text.length > fileLimit || !text.isWellFormed()) return null
  const styles = []
  const budget=ui?.budget ?? {css:256*1024,styles:32,tags:6000}
  function addCSS(css, fields) {
    if (typeof css !== 'string' || css.length > Math.min(budget.css,fileLimit) ||
      !budget.styles || fields.has('disabled') || !css.isWellFormed()) return
    budget.css -= css.length
    const condition = fields.get('media')
    if (condition && (!media.test(condition) || unsafeFunction.test(condition))) return
    const safe = staticCSS(css,false,ui?.selector)
    if (safe) {
      budget.styles--
      const rules=ui?'@scope (#'+ui.panel+'){'+safe+'}':safe
      styles.push('<style' + (condition ? ' media="' + quote(condition) + '"' : '') + '>' + rules + '</style>')
    }
  }
  const tag = /<(\/?)([a-zA-Z][\w-]*)(?=[\s/>])/y
  const body = []
  const stack = []
  let htmlAttrs = '', rootStyle = '', bodyAttrs = '', at = 0
  while (at < text.length) {
    const start = text.indexOf('<',at)
    if (start < 0) { body.push(escapeText(text.slice(at))); break }
    body.push(escapeText(text.slice(at,start)))
    if (--budget.tags < 0) return null
    if (text.startsWith('<!--',start)) {
      const end = text.indexOf('-->',start+4)
      if (end < 0) break
      at = end+3
      continue
    }
    tag.lastIndex = start
    const match = tag.exec(text)
    if (!match && !/^<[!?]/.test(text.slice(start,start+2))) {
      body.push('&lt;')
      at = start+1
      continue
    }
    const from = match ? tag.lastIndex : start+2
    let end = from, quoted = ''
    for (; end < text.length; end++) {
      const c = text[end]
      if (quoted) { if (c === quoted) quoted = '' }
      else if (c === '"' || c === "'") quoted = c
      else if (c === '>') break
      if (end - start > 8192) return null
    }
    if (end === text.length) break
    at = end+1
    if (!match) continue
    const element = match[2].toLowerCase()
    if (match[1]) {
      const pos = stack.findLastIndex(item=>item.element===element)
      if (pos !== -1) while (stack.length > pos) body.push(stack.pop().close)
      continue
    }
    const fields = attributes(text.slice(from,end))
    if (element === 'style' || (skip.has(element) && !(ui && element==='select'))) {
      if ((element === 'svg' || element === 'math') && text[end-1] === '/') continue
      const close = new RegExp('</' + element + '\\s*>','ig')
      close.lastIndex = at
      const stop = close.exec(text)
      if (!stop) break
      if (element === 'style') addCSS(text.slice(at,stop.index),fields)
      if (ui && element==='textarea') {
        const node=ui.node(element,fields)
        if (node) body.push(node.open,escapeText(text.slice(at,stop.index)),node.close)
      }
      at = close.lastIndex
    } else if (element === 'link' && fields.get('rel')?.trim().toLowerCase() === 'stylesheet') {
      const key = relativeFile(name,fields.get('href'))
      if (key && /\.css$/i.test(key)) addCSS(candidates.get(key)?.text,fields)
    } else if (element === 'html') {
      if (ui) {
        htmlAttrs=ui.root(fields)
        continue
      }
      // Even the root's inline CSS must follow the generated policy.
      const css = staticCSS(fields.get('style') ?? '',true)
      rootStyle = css ? '<style>:root{' + css + '}</style>' : ''
      fields.delete('style')
      htmlAttrs = visibleAttributes(fields)
    } else if (element === 'body') bodyAttrs = ui ? ui.root(fields) : visibleAttributes(fields)
    else if (ui) {
      if (stack.length>=96) return null
      const node=ui.node(element,fields)
      if (!node) continue
      body.push(node.open)
      if (node.close) stack.push({element,close:node.close})
    }
    else if (elements.has(element)) {
      if (stack.length >= 96) return null
      const fixed = element === 'button' ? ' type="button" disabled' : ''
      body.push('<' + element + fixed + visibleAttributes(fields) + '>')
      if (!empty.has(element)) stack.push({element,close:'</'+element+'>'})
    }
  }
  while (stack.length) body.push(stack.pop().close)
  return {body,styles,htmlAttrs,bodyAttrs,rootStyle}
}

export function previewDocument(name,text,files=[]) {
  const parsed=parseDocument(name,text,catalog(files,/\.css$/i))
  if (!parsed) return unavailable
  const {body,styles,htmlAttrs,bodyAttrs,rootStyle}=parsed
  const result = '<!doctype html><html' + htmlAttrs + '><head>' + head + styles.join('') + rootStyle +
    '</head><body' + bodyAttrs + '>' + body.join('') + '</body></html>'
  return result.length <= 1024 * 1024 ? result : unavailable
}

// Interaction is limited to native controls within this document. There is
// no href, location, form, executable source or communication with the host.
// A label selects a route radio beside a section, or at the top of a page.
// Radio values and DOM IDs for routing never come from a project attribute.
const nativeElements=set('label input textarea select option optgroup fieldset legend output progress meter')
const editableTypes=set('text search number range checkbox radio date time')
const idAllowed=id=>typeof id==='string' && /^[\p{L}\p{N}_.:-]{1,128}$/u.test(id)
const noFill=' autocomplete="off" autocorrect="off" spellcheck="false" autocapitalize="off"'
const radioStyle='position:absolute!important;width:1px!important;height:1px!important;opacity:0!important;'+
  'display:block!important;visibility:visible!important;pointer-events:none!important;margin:0!important;padding:0!important'
function routeRadio(id,initial=false) {
  return '<input name="uni-route" type="radio" id="'+id+'" tabindex="-1" autocomplete="off" style="'+radioStyle+'"'+
    (initial?' checked':'')+'>'
}
function route(href,page) {
  const url=href.trim()
  if (!url || url.length>1500 || /[\x00-\x1f\x7f\\]/.test(url)) return
  const hash=url.indexOf('#')
  const name=hash===0?page:relativeFile(page,url)
  if (!name || !/\.html?$/i.test(name)) return
  let fragment=''
  if (hash>=0) {
    try { fragment=decodeURIComponent(url.slice(hash+1)) } catch { return }
    if (fragment && !idAllowed(fragment)) return
  }
  return {name,fragment}
}

function interactivePage(name,index,budget) {
  const links=[],groups=new Map(),targets=new Map()
  const prefix='uni-'+index+'-'
  const userId=id=>prefix+'user-'+id
  // Scope every project rule to its page. Neither another page nor the
  // generated page picker should inherit a project's global body styles.
  function selector(text) {
    return text.replace(/#([\p{L}\p{N}_-]+)/gu,(_,id)=>'#'+userId(id))
      .replace(/:root\b/gi,'uni-root')
      .replace(/(^|[,\s>+~(])(html|body|a)(?=$|[\s.#:[>+~),])/gi,(_,before,tag)=>{
        const name=tag.toLowerCase()
        return before+(name==='a'?':is(a,label[data-uni-link])':name==='html'?'uni-root':'uni-body')
      })
  }
  function attrs(fields) {
    const result=new Map(fields)
    const id=fields.get('id')
    if (idAllowed(id)) result.set('id',userId(id))
    else result.delete('id')
    for (const key of result.keys()) if (key.startsWith('data-uni-')) result.delete(key)
    return visibleAttributes(result)
  }
  function target(id,record) {
    if (idAllowed(id)) targets.set(id,targets.has(id)?null:record)
  }
  function root(fields) {
    target(fields.get('id'),{route:prefix+'top'})
    return attrs(fields)
  }
  function control(element,fields) {
    const type=(fields.get('type')??'text').trim().toLowerCase() || 'text'
    if (element==='input' && !editableTypes.has(type)) return null
    let extra=''
    if (element==='input' || element==='select' || element==='textarea') {
      extra+=noFill
      if (!fields.has('disabled') && !fields.has('readonly')) budget.controls++
    }
    if (element==='input') {
      extra+=' type="'+type+'"'
      if (type==='radio') {
        const group=fields.get('name')
        if (group) {
          if (!groups.has(group)) groups.set(group,groups.size)
          extra+=' name="'+prefix+'group-'+groups.get(group)+'"'
        }
      }
      if (type==='checkbox' || type==='radio') {
        if (fields.has('checked')) extra+=' checked'
      } else if (fields.has('value')) extra+=' value="'+quote(fields.get('value'))+'"'
    }
    if (element==='label' && idAllowed(fields.get('for'))) extra+=' for="'+userId(fields.get('for'))+'"'
    if (element==='option' && fields.has('selected')) extra+=' selected'
    if ((element==='option' || element==='optgroup') && fields.has('label')) extra+=' label="'+quote(fields.get('label'))+'"'
    if (element==='select' && fields.has('multiple')) extra+=' multiple'
    if (fields.has('disabled')) extra+=' disabled'
    if (element==='input' || element==='textarea') {
      if (fields.has('readonly')) extra+=' readonly'
      if (fields.has('placeholder')) extra+=' placeholder="'+quote(fields.get('placeholder'))+'"'
      for (const key of ['rows','cols','size','maxlength']) {
        const n=fields.get(key)
        if (/^[1-9]\d{0,3}$/.test(n) && +n<=(key==='maxlength'?4000:100)) extra+=' '+key+'="'+n+'"'
      }
    }
    if (element==='meter' || element==='progress' || element==='input') {
      for (const key of ['min','max','step','value']) {
        if (key==='value' && element==='input') continue
        const n=fields.get(key)
        if (/^-?\d{1,8}(?:\.\d{1,6})?$/.test(n)) extra+=' '+key+'="'+n+'"'
      }
    }
    return extra
  }
  function node(element,fields) {
    if (!elements.has(element) && !nativeElements.has(element)) return
    let extra=''
    if (nativeElements.has(element)) {
      extra=control(element,fields)
      if (extra===null) return
    } else if (element==='details') budget.controls++
    else if (element==='button') extra=' type="button" disabled'
    const id=fields.get('id')
    const anchor={}
    if (!['option','optgroup'].includes(element)) target(id,anchor)
    if (element==='a' && fields.get('name')!==id) target(fields.get('name'),anchor)
    const point=()=>anchor.route?routeRadio(anchor.route):''
    if (element==='a' && fields.has('href')) {
      const link={to:route(fields.get('href'),name)}
      links.push(link)
      fields.delete('role')
      const visible=attrs(fields)
      return {
        open:()=>point()+(link.route?'<label data-uni-link role="link" for="'+link.route+'"'+visible+'>':
          '<a aria-disabled="true"'+visible+'>'),
        close:()=>link.route?'</label>':'</a>'
      }
    }
    const open='<'+element+extra+attrs(fields)+'>'
    return {open:()=>point()+open,close:element==='input' || empty.has(element)?'':'</'+element+'>'}
  }
  return {name,index,budget,selector,root,node,links,targets,top:prefix+'top',panel:prefix+'view'}
}

const shellCSS='html,body{margin:0;min-height:100%;background:white;color:black}'+
  'uni-root,uni-body{display:block}uni-body{margin:8px}'+
  'body{height:100dvh;display:flex;flex-direction:column}'+
  'body>uni-view{position:relative;display:none;flex:1 1 auto;min-height:0;overflow:auto;isolation:isolate}'+
  'body>uni-view:has(input[name="uni-route"]:checked){display:block}'+
  // A label selects the target but WebKit does not always move focus to
  // that radio. Snap only for the first frames, allowing free scroll after.
  'body>uni-view{scroll-snap-type:y mandatory}'+
  '@keyframes uni-locate{from,to{scroll-snap-align:start}}'+
  'body>uni-view input[name="uni-route"]:checked{animation:uni-locate .24s linear}'+
  '@supports not selector(:has(*)){body>uni-view:first-of-type{display:block}}'+
  'body>nav{position:relative;z-index:2;display:flex;flex:0 0 auto;gap:6px;padding:8px;overflow:auto;'+
  'font:13px system-ui;background:#171819;color:#e3e3e4}'+
  'body>nav label{border-radius:6px;white-space:nowrap;padding:5px 10px}'+
  'body>nav label:hover{background:#343638}body>nav label,label[data-uni-link]{cursor:pointer}'+
  ':where(label[data-uni-link]){color:LinkText;text-decoration:underline}'+
  'uni-body input[name="uni-route"]:checked+*{outline:2px solid #4c8bf5;outline-offset:3px}'
const noInteraction=()=>({html:unavailable.replace('静态','交互'),pages:[],links:0,fragments:0,controls:0,skipped:0})

// Follow only explicit, reachable references among the supplied files. The
// selected document is authoritative. Do not inspect other HTML or styles.
export function interactiveDocument(name,text,files=[]) {
  if (!validName(name) || !/\.html?$/i.test(name)) return noInteraction()
  const candidates=catalog(files,/\.(?:html?|css)$/i)
  const pages=new Map(),seen=new Set(),queue=[name]
  let budget={css:256*1024,styles:32,tags:6000,controls:0,html:512*1024}
  for (const key of queue) {
    if (pages.size>=8) break
    if (seen.has(key)) continue
    seen.add(key)
    const source=key===name?text:candidates.get(key)?.text
    if (typeof source!=='string' || source.length>budget.html) {
      if (key===name) return noInteraction()
      continue
    }
    const page=interactivePage(key,pages.size,{...budget,html:budget.html-source.length})
    page.doc=parseDocument(key,source,candidates,page)
    if (!page.doc || page.budget.controls>256) {
      if (key===name) return noInteraction()
      continue
    }
    budget=page.budget
    pages.set(key,page)
    for (const link of page.links) if (link.to && candidates.has(link.to.name) && !seen.has(link.to.name)) queue.push(link.to.name)
  }
  const result={pages:[...pages.keys()],links:0,fragments:0,controls:budget.controls,skipped:0}
  let points=0
  for (const page of pages.values()) for (const link of page.links) {
    const target=link.to && pages.get(link.to.name)
    if (!target || result.links+result.fragments>=512) { result.skipped++; continue }
    if (link.to.fragment) {
      const dest=target.targets.get(link.to.fragment)
      if (!dest || (!dest.route && points>=128)) { result.skipped++; continue }
      dest.route??='uni-fragment-'+(++points)
      link.route=dest.route
      result.fragments++
    } else {
      link.route=target.top
      result.links++
    }
  }
  const tabs=[],styles=[],views=[]
  for (const page of pages.values()) {
    const {htmlAttrs,bodyAttrs,body,styles:layout}=page.doc
    tabs.push('<label for="'+page.top+'">'+quote(page.name)+'</label>')
    styles.push('<style>body:has(#'+page.panel+' input[name="uni-route"]:checked)>nav label[for="'+page.top+'"]{background:#44474a;color:white}</style>')
    const content=body.map(token=>typeof token==='function'?token():token).join('')
    views.push('<uni-view id="'+page.panel+'">'+routeRadio(page.top,page.index===0)+
      '<uni-root'+htmlAttrs+'><uni-body'+bodyAttrs+'>'+content+'</uni-body></uni-root></uni-view>')
    styles.push(...layout)
  }
  const picker=tabs.length>1?'<nav aria-label="同版本页面">'+tabs.join('')+'</nav>':''
  const html='<!doctype html><html><head>'+head+'<style>'+shellCSS+'</style>'+styles.join('')+
    '</head><body>'+picker+views.join('')+'</body></html>'
  return html.length<=1024*1024?{html,...result}:noInteraction()
}
