// Pure, bounded static analysis. The same source runs in the isolated
// node:test process and in the no-CLI fallback. No path here is opened.
const styles=/\.css$/i
const scripts=/\.[cm]?js$/i

function localPath(owner,url,type) {
  if (typeof url!=='string' || url.length>1024) return null
  const path=url.trim().split(/[?#]/,1)[0]
  if (!path || path.startsWith('/') || /[<>{}$\\:&\x00-\x1f]/.test(path) ||
      (type==='module' && !/^\.\.?\//.test(path))) return null
  const parts=owner.split('/').slice(0,-1)
  for (const segment of path.split('/')) {
    if (segment==='.') continue
    if (segment==='..') {
      if (!parts.length) return null
      parts.pop()
      continue
    }
    let name
    try { name=decodeURIComponent(segment) } catch { return null }
    if (!name || name.startsWith('.') || name!==name.trim() || /[\x00-\x1f\x7f/\\:<>{}$]/.test(name)) return null
    parts.push(name)
  }
  const target=parts.join('/').normalize('NFC')
  return target.length<=480 && (type==='css'?styles:scripts).test(target) ? target : null
}

// Only leading CSS imports are unambiguous. Rules inside selectors, strings,
// comments and data URLs must not turn into additional dependencies.
function css(text,add) {
  let i=0
  const token=/@(import|charset|layer)\b/iy
  const value=/\s*(?:url\(\s*(?:"([^"\\\r\n]*)"|'([^'\\\r\n]*)'|([^()'"\s\\]+))\s*\)|"([^"\\\r\n]*)"|'([^'\\\r\n]*)')/iy
  while (i<text.length) {
    if (/\s/.test(text[i])) {i++; continue}
    if (text.startsWith('/*',i)) {
      const end=text.indexOf('*/',i+2)
      if (end<0) return
      i=end+2
      continue
    }
    token.lastIndex=i
    const start=token.exec(text)
    if (!start) return
    i=token.lastIndex
    if (start[1].toLowerCase()==='import') {
      value.lastIndex=i
      const match=value.exec(text)
      if (!match) {add(null,'css');return}
      add(match.slice(1).find(v=>v!==undefined),'css')
      i=value.lastIndex
    }
    while (i<text.length && text[i]!==';') {
      if (text[i]==='{') return
      if (text.startsWith('/*',i)) {
        const end=text.indexOf('*/',i+2)
        if (end<0) return
        i=end+2
      } else i++
    }
    i++
  }
}

function attrs(tag) {
  const fields=new Map()
  const attr=/([^\s/"'=<>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>]+)))?/y
  let i=0
  while (i<tag.length) {
    if (/\s/.test(tag[i]) || tag[i]==='/') {i++;continue}
    attr.lastIndex=i
    const item=attr.exec(tag)
    if (!item) return null
    const key=item[1].toLowerCase()
    if (fields.has(key)) return null
    fields.set(key,item[2]??item[3]??item[4]??'')
    i=attr.lastIndex
  }
  return fields
}

function html(text,add) {
  const start=/<([A-Za-z][\w-]*)\b/y
  const refs=[]
  const collect=(url,type)=>refs.push([url,type])
  let i=0,base=false
  while ((i=text.indexOf('<',i))>=0) {
    if (text.startsWith('<!--',i)) {
      const end=text.indexOf('-->',i+4)
      if (end<0) break
      i=end+3
      continue
    }
    start.lastIndex=i
    const found=start.exec(text)
    if (!found) {i++;continue}
    const name=found[1].toLowerCase()
    i=start.lastIndex
    let quote=''
    while (i<text.length) {
      const c=text[i++]
      if (quote) { if (quote===c) quote=''; continue }
      if (c==='"' || c==="'") quote=c
      else if (c==='>') break
    }
    if (quote || text[i-1]!=='>') break
    const a=attrs(text.slice(start.lastIndex,i-1))
    if (name==='base' && (!a || a.has('href'))) base=true
    if (name==='link' && a?.has('href')) {
      const rel=a.get('rel')?.toLowerCase().split(/\s+/)??[]
      if (rel.includes('stylesheet')) collect(a.get('href'),'css')
      else if (rel.includes('modulepreload')) collect(a.get('href'),'script')
    }
    if (name==='script' && a?.has('src') &&
        /^(?:module|(?:text|application)\/(?:javascript|ecmascript)|)$/i.test(a.get('type')??'')) collect(a.get('src'),'script')
    if (['script','style','textarea','title','template','noscript','iframe','xmp'].includes(name)) {
      const close=new RegExp('</'+name+'\\s*>','ig')
      close.lastIndex=i
      const end=close.exec(text)
      if (!end) break
      if (name==='style') css(text.slice(i,end.index),collect)
      i=close.lastIndex
    }
  }
  for (const [url,type] of refs) add(base?null:url,type)
}

// A sparse workspace has three distinct states. An absent catalog entry
// means unverified. Only a recorded absence or deletion proves a broken link.
// Each stylesheet is scanned once, including cycles and layered @imports.
export function resourceReport(files,sources,staticImports) {
  const known=new Map()
  for (const entry of [...sources,...files]) known.set(entry.name.normalize('NFC'),entry.hash!==null)
  return files.map(({name,text})=>{
    const row={matched:0,unverified:0,missing:0,example:null,modules:false}
    if (text===null) return row
    function add(url,type) {
      if (row.matched+row.unverified+row.missing>=512) {row.unverified++;return}
      const target=localPath(name,url,type)
      if (!target || !known.has(target)) row.unverified++
      else if (known.get(target)) row.matched++
      else {
        row.missing++
        row.example??=target.slice(0,120).toWellFormed()
      }
    }
    if (/\.html?$/i.test(name)) html(text,add)
    else if (styles.test(name)) css(text,add)
    else if (/\.m?js$/i.test(name)) {
      const paths=staticImports?.(text)
      if (paths) {
        row.modules=true
        for (const url of paths) add(url,'module')
      }
    }
    return row
  })
}
