import test from 'node:test'
import assert from 'node:assert/strict'
import { rich } from '../../web/desk/markdown.js'

test('Chinese and English paragraphs preserve line breaks and heading levels', () => {
  assert.equal(rich(null),'')
  assert.equal(rich(' \r\n\t '),'')
  assert.equal(rich('# 进度\r\n中英混排 **完成** 👍\rReady __now__\n\n##修改\n第二段'),
    '<h1>进度</h1><p>中英混排 <strong>完成</strong> 👍<br>Ready <strong>now</strong></p>' +
    '<h2>修改</h2><p>第二段</p>')
  assert.equal(rich('###### Small\n####### Normal'),'<h6>Small</h6><p>####### Normal</p>')
})

test('Ordered, Chinese and nested lists close before the next block', () => {
  const text = ['3、开发','  - 样例','  * `a.js`','4）复核','• 结束','> **引用**','> Next','正文'].join('\n')
  assert.equal(rich(text),'<ol start="3"><li>开发<ul><li>样例</li><li><code>a.js</code></li></ul></li>' +
    '<li>复核</li></ol><ul><li>结束</li></ul><blockquote><strong>引用</strong><br>Next</blockquote><p>正文</p>')
  assert.equal(rich('1. First\n2) Next'),'<ol><li>First</li><li>Next</li></ol>')
  assert.equal(rich('- **开发**\n  补充说明\n- 审核'),'<ul><li><strong>开发</strong><br>补充说明</li><li>审核</li></ul>')
  assert.equal(rich('v1.0\n3.14'),'<p>v1.0<br>3.14</p>')
})

test('Inline code is literal within bold text and accepts a longer outer fence', () => {
  assert.equal(rich('**查看 `**文本** & <>&`**'),'<p><strong>查看 <code>**文本** &amp; &lt;&gt;&amp;</code></strong></p>')
  assert.equal(rich('Code ``a`b`` and \\*\\*plain\\*\\*'),'<p>Code <code>a`b</code> and **plain**</p>')
  assert.equal(rich('```inline```'),'<p><code>inline</code></p>')
  assert.equal(rich('**未完 `a < b'),'<p>**未完 `a &lt; b</p>')
})

test('Fenced blocks retain raw indentation and have exactly one local copy control per block', () => {
  const html = rich('````c++\r\n  x < y && z;\r\n```\r\n\t**x**\r\n````\r\n~~~\nplain\n~~~')
  assert.ok(html.includes('<div class="md-code"><div class="md-code-head"><span>c++</span>'))
  assert.ok(html.includes('<pre><code>  x &lt; y &amp;&amp; z;\n```\n\t**x**</code></pre>'))
  assert.ok(html.includes('<span>代码</span>'))
  assert.ok(html.includes('<pre><code>plain</code></pre>'))
  assert.equal(html.match(/<button type="button" data-op="copy-code">复制代码<\/button>/g)?.length,2)
  assert.doesNotMatch(html,/<strong>/)
})

test('Streaming partial fences expose the received source and close all generated markup', () => {
  const text = '前言\n```html\n<div>流式</div>\n  <script>alert(1)</script>'
  const html = rich(text)
  assert.ok(html.startsWith('<p>前言</p><div class="md-code">'))
  assert.ok(html.endsWith('<pre><code>&lt;div&gt;流式&lt;/div&gt;\n  &lt;script&gt;alert(1)&lt;/script&gt;</code></pre></div>'))
  assert.equal(rich(text+'\n```\n结束'),html+'<p>结束</p>')
  for (let i = 0; i <= text.length; i++) {
    const part = rich(text.slice(0,i))
    assert.doesNotMatch(part,/<script|<div>/i)
    assert.equal(part.match(/<pre>/g)?.length,part.match(/<\/pre>/g)?.length)
    assert.equal(part.match(/<code>/g)?.length,part.match(/<\/code>/g)?.length)
  }
})

test('Tables align cells, handle escaped and inline-code pipes and keep malformed rows visible', () => {
  const html = rich(['| 项目 | 备注 | 分数 |','|:---|:---:|---:|','|**甲**| `a|b` | 9 |','乙 | X \\| Y | 7','内容'].join('\n'))
  assert.ok(html.startsWith('<div class="md-table"><table><thead><tr><th class="md-left">项目</th>'))
  assert.ok(html.includes('<td class="md-left"><strong>甲</strong></td><td class="md-center"><code>a|b</code></td>'))
  assert.ok(html.includes('<td class="md-center">X | Y</td><td class="md-right">7</td>'))
  assert.ok(html.endsWith('</tbody></table></div><p>内容</p>'))
  assert.equal(rich('a | b\n---|oops'),'<p>a | b<br>---|oops</p>')
  assert.ok(rich('a | b\n---|---\n1|2|3').endsWith('<p>1|2|3</p>'))
  assert.doesNotMatch(rich('a | b\n---|---|---'),/<table>/)
})

test('Untrusted HTML, links, images and attributes never create active elements or arbitrary controls', () => {
  const payload = '<img src=x onerror="bad()"><a href=javascript:alert(1) onclick=bad()>click</a>'
  const markdown = [payload,'![image](https://invalid.example/a.png) [外链](javascript:bad)',
    '**</strong><iframe srcdoc="bad"></iframe>**','> '+payload,'# '+payload,'- '+payload,
    '| 一 | 二 |','|---|---|','| '+payload+' | <svg/onload=alert(1)> |',
    '```html" onclick="bad','</code></pre><button data-op="approve">test</button>','```'].join('\n')
  const html = rich(markdown)
  assert.ok(html.includes('&lt;img src=x onerror=&quot;bad()&quot;&gt;'))
  assert.ok(html.includes('&lt;/code&gt;&lt;/pre&gt;&lt;button data-op=&quot;approve&quot;&gt;'))
  assert.equal(html.match(/<button\b/g)?.length,1)
  for (const [tag] of html.matchAll(/<[^>]*>/g)) {
    assert.doesNotMatch(tag,/\s(?:href|src|style|on\w+)\s*=|<(?:img|a|svg|iframe|script|link|object|style)\b/i)
  }
  assert.equal(rich('a & "b" <c> \'d\' &lt;'),'<p>a &amp; &quot;b&quot; &lt;c&gt; &#39;d&#39; &amp;lt;</p>')
})

test('Pathological delimiter runs and deeply indented lists require no recursive parsing', () => {
  const line = '*'.repeat(150000)+'a'+'`'.repeat(160000)+'<tail>'
  assert.equal(rich(line),'<p>'+line.slice(0,-6)+'&lt;tail&gt;</p>')
  const list = Array.from({length:450},(_,i) => ' '.repeat(i)+'- item').join('\n')
  const html = rich(list)
  assert.equal(html.match(/<li>/g)?.length,450)
  assert.equal(html.match(/<ul>/g)?.length,8)
  assert.equal(html.match(/<\/ul>/g)?.length,8)
  const row = '|-'.repeat(80000)
  assert.doesNotMatch(rich('a | b\n'+row),/<table>/)
})
