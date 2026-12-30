// Deliberately small text-only Markdown subset. Never parse incoming HTML or
// produce URLs. The same renderer handles an incomplete streaming response.
const entities = { '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' }
const escape = text => text.replace(/[&<>"']/g, char => entities[char])
const tick = '\x60'

function afterRun(text, start) {
  let end = start + 1
  while (text[end] === text[start]) end++
  return end
}

// Scan each delimiter run once. Unpaired marks remain literal. In table
// mode, neither an escaped pipe nor a pipe inside code starts a new cell.
function inline(line, table = false) {
  if (!table && !/[\\*_\x60]/.test(line)) return escape(line)
  const cells = []
  let parts = [], start = 0, code = 0, strong = null
  const flush = end => { if (start < end) parts.push(escape(line.slice(start,end))) }
  const cell = end => {
    flush(end)
    cells.push(parts.join('').trim())
    parts = []
    strong = null
  }
  for (let i = 0; i < line.length;) {
    const c = line[i]
    if (c === tick) {
      const end = afterRun(line,i)
      if (!code) {
        flush(i)
        start = i
        code = end - i
      } else if (end - i === code) {
        parts.push('<code>' + escape(line.slice(start + code,i)) + '</code>')
        start = end
        code = 0
      }
      i = end
    } else if (code) i++
    else if (c === '\\' && /[\\*_\x60|]/.test(line[i+1] ?? '')) {
      flush(i)
      parts.push(line[i+1])
      i = start = i+2
    } else if (c === '*' || c === '_') {
      const end = afterRun(line,i)
      if (end-i === 2) {
        if (!strong && end < line.length && !/\s/.test(line[end])) {
          flush(i)
          strong = { marker:c, index:parts.length }
          parts.push(c+c)
          start = end
        } else if (strong?.marker === c && !/\s/.test(line[i-1])) {
          flush(i)
          parts[strong.index] = '<strong>'
          parts.push('</strong>')
          strong = null
          start = end
        }
      }
      i = end
    } else if (table && c === '|') {
      if (i) cell(i)
      if (cells.length > 64) return []
      i = start = i+1
    } else i++
  }
  if (!table) {
    flush(line.length)
    return parts.join('')
  }
  if (start < line.length || parts.length) cell(line.length)
  return cells
}

function alignments(line) {
  if (!line?.includes('|') || !line.includes('-')) return
  // Only a plain separator row makes the preceding line a table header.
  const cells = line.trim().split('|',67)
  if (!cells[0]) cells.shift()
  if (!cells.at(-1)) cells.pop()
  if (!cells.length || cells.length > 64) return
  const styles = []
  for (const cell of cells) {
    const value = cell.trim()
    if (!/^:?-+:?$/.test(value)) return
    const left = value.startsWith(':'), right = value.endsWith(':')
    const align = left && right ? 'center' : left ? 'left' : right ? 'right' : ''
    styles.push(align ? ' class="md-' + align + '"' : '')
  }
  return styles
}

function tableRow(cells, styles, tag) {
  return '<tr>' + cells.map((cell,index) =>
    '<' + tag + styles[index] + '>' + cell + '</' + tag + '>'
  ).join('') + '</tr>'
}

function listItem(line) {
  const marker = /^(\s*)(?:[-+*•]\s+|(\d{1,9})(?:[.)]\s+|[、．）]\s*))/.exec(line)
  if (!marker) return
  return { type:marker[2] ? 'ol' : 'ul', number:Number(marker[2]),
    indent:marker[1].length, text:line.slice(marker[0].length) }
}

function codeBlock(info, content) {
  const language = info.trim().split(/\s+/,1)[0]
  const label = /^[\p{L}\p{N}_.+#-]{1,40}$/u.test(language) ? language : '代码'
  return '<div class="md-code"><div class="md-code-head"><span>' + escape(label) + '</span>' +
    '<button type="button" data-op="copy-code">复制代码</button></div>' +
    '<pre><code>' + escape(content) + '</code></pre></div>'
}

export function rich(text) {
  const lines = String(text ?? '').replace(/\r\n?/g,'\n').split('\n')
  const out = [], paragraph = []
  const flush = () => {
    if (paragraph.length) out.push('<p>' + paragraph.join('<br>') + '</p>')
    paragraph.length = 0
  }

  for (let i = 0; i < lines.length;) {
    const line = lines[i].trim()
    if (!line) { flush(); i++; continue }

    if (line.startsWith(tick.repeat(3)) || line.startsWith('~~~')) {
      const width = afterRun(line,0)
      const info = line.slice(width)
      if (line[0] === tick && info.includes(tick)) {
        paragraph.push(inline(line))
        i++
        continue
      }
      flush()
      const from = ++i
      while (i < lines.length) {
        const closing = lines[i].trim()
        if (closing[0] === line[0] && closing.length >= width && afterRun(closing,0) === closing.length) break
        i++
      }
      out.push(codeBlock(info,lines.slice(from,i).join('\n')))
      i++
      continue
    }

    const title = /^(#{1,6})(?:\s+|(?=[\u3400-\u9fff]))/.exec(line)
    if (title) {
      flush()
      const tag = 'h' + title[1].length
      out.push('<' + tag + '>' + inline(line.slice(title[0].length)) + '</' + tag + '>')
      i++
      continue
    }
    if (line.startsWith('>')) {
      flush()
      const quote = []
      while (i < lines.length && lines[i].trimStart().startsWith('>'))
        quote.push(inline(lines[i++].trimStart().slice(1).trim()))
      out.push('<blockquote>' + quote.join('<br>') + '</blockquote>')
      continue
    }

    let item = listItem(lines[i])
    if (item) {
      flush()
      const stack = []
      const close = () => out.push('</li></' + stack.pop().type + '>')
      while (item) {
        while (stack.length && stack.at(-1).indent > item.indent) close()
        if (stack.length >= 8) item.indent = stack.at(-1).indent
        if (stack.at(-1)?.indent === item.indent && stack.at(-1).type !== item.type) close()
        if (stack.at(-1)?.indent === item.indent) out.push('</li>')
        else {
          const start = item.type === 'ol' && item.number !== 1 ? ' start="' + item.number + '"' : ''
          out.push('<' + item.type + start + '>')
          stack.push(item)
        }
        out.push('<li>' + inline(item.text))
        i++
        // Keep indented prose with its item, while allowing a following
        // heading, quote, table or fence to open its own block.
        item = undefined
        while (i < lines.length) {
          item = listItem(lines[i])
          if (item) break
          const body = lines[i].trimStart()
          if (!body || lines[i].length - body.length <= stack.at(-1).indent ||
            /^(?:#{1,6}|>|\x60{3}|~{3})/.test(body) || (body.includes('|') && alignments(lines[i+1]))) break
          out.push('<br>' + inline(body.trimEnd()))
          i++
        }
      }
      while (stack.length) close()
      continue
    }

    const styles = line.includes('|') && alignments(lines[i+1])
    if (styles) {
      const headers = inline(line,true)
      if (headers.length === styles.length) {
        flush()
        out.push('<div class="md-table"><table><thead>',tableRow(headers,styles,'th'),'</thead><tbody>')
        i += 2
        while (i < lines.length && lines[i].includes('|')) {
          const cells = inline(lines[i].trim(),true)
          if (!cells.length || cells.length > styles.length) break
          out.push(tableRow(cells,styles,'td'))
          i++
        }
        out.push('</tbody></table></div>')
        continue
      }
    }
    paragraph.push(inline(line))
    i++
  }
  flush()
  return out.join('')
}
