import test from 'node:test'
import assert from 'node:assert/strict'
import { previewDocument } from '../../web/desk/preview.js'

const render = (html,files) => previewDocument('pages/index.html',html,files)
const active = /<(?:script|link|base|form|input|select|textarea|iframe|object|embed|svg|math|template|audio|video|source|applet)\b|\s(?:on[a-z]+|href|src|srcset|background|action|formaction|ping|target|srcdoc|autofocus)\s*=/i

test('preview keeps static layout, responsive CSS and inline styles in document order',() => {
  const html = '<!DOCTYPE html><html lang="zh-CN" data-theme="dusk" style="--root:gold"><head>' +
    '<style>:root{--ink:#abc}main{color:var(--ink)}</style>' +
    '<LINK REL="StyleSheet" HREF="../styles/%E5%9F%BA%E7%A1%80%20v1.css?v=42#main" media="screen">' +
    '<link href=./local.css rel=stylesheet><style>main{color:teal}</style></head>' +
    '<body class="app"><main id="a" style="width:clamp(10px, 32vw, 64px)">' +
    '<h1>山 &amp; 海</h1><p>2 &lt; 3</p></main></body></html>'
  const files = [
    {name:'styles/基础 v1.css',text:'main { display:grid; grid-template-columns:1fr 1fr } @media(max-width:620px){main{display:block}}'},
    {name:'pages/local.css',text:'body { background:linear-gradient(120deg,#abc,rgba(2,3,4,.3)) }'},
    {name:'pages/unused.css',get text(){ throw new Error('unreferenced CSS must not be read') }}
  ]
  const result = render(html,files)
  assert.equal(render(html,files),result)
  assert.ok(result.startsWith('<!doctype html><html lang="zh-CN" data-theme="dusk">'))
  assert.ok(result.indexOf('--root:gold') > result.indexOf('Content-Security-Policy'))
  assert.match(result,/<body class="app"><main id="a" style="width:clamp\(10px, 32vw, 64px\);">/)
  assert.match(result,/<h1>山 &amp; 海<\/h1><p>2 &lt; 3<\/p>/)
  assert.match(result,/--ink:#abc;.*<style media="screen">.*display:grid;.*@media\(max-width:620px\).*linear-gradient.*color:teal;/)
  assert.doesNotMatch(result,/color:red|<link|\.css/)
})

test('preview never dereferences missing, remote, ambiguous or out-of-project styles',() => {
  const css = {name:'site.css',text:'p{color:purple}'}
  for (const path of ['../../site.css','/site.css','//host/site.css','https://host/site.css',
    'file:///site.css','../%2e%2e/site.css','..%2fsite.css','..\\site.css','../%zz/site.css',
    'data:text/css,p{color:red}','../other.css']) {
    const doc = render('<link rel=stylesheet href="' + path + '"><p>text</p>',[css])
    assert.doesNotMatch(doc,/<style|<link|host|purple/,path)
  }
  const link = '<link rel=stylesheet href="../site.css">'
  assert.doesNotMatch(render(link),/<style/)
  assert.doesNotMatch(render(link,[css,css]),/<style/)
  assert.doesNotMatch(render(link,[{...css,text:null}]),/<style/)
  assert.doesNotMatch(render(link.replace('<link','<link disabled'),[css]),/<style/)
  assert.doesNotMatch(render(link.replace('stylesheet','preload'),[css]),/<style/)
  assert.match(render(link,[css]),/color:purple/)
  assert.doesNotMatch(render(link),/color:purple/)
})

test('preview reconstructs a fixed restrictive policy and strips network, form and navigation surfaces',() => {
  const doc = render('<meta http-equiv="refresh" content="0;url=https://outside.invalid">' +
    '<meta http-equiv="Content-Security-Policy" content="default-src *">' +
    '<base href="//outside.invalid/"><link rel=dns-prefetch href="//outside.invalid">' +
    '<body onload=bad() background=bad><a href="javascript:bad()" target=_top ping="bad">可见链接文字</a>' +
    '<a href="#jump">锚点</a><img src="bad" srcset="bad" onerror="bad()" alt="替代文字">' +
    '<form action="/bad"><input autofocus name=bad><textarea>bad</textarea><select>bad</select>' +
    '<button formaction="/bad" onclick="bad()">确定</button></form>' +
    '<script type=module>bad()</script><iframe srcdoc="<script>bad()</script>">bad</iframe>' +
    '<svg><image href="bad"/></svg><math><mi>bad</mi></math><object data="bad">bad</object>' +
    '<template><img src="bad"></template><embed src="bad"><audio src="bad"></audio>' +
    '<video poster="bad"></video><picture><source srcset=bad></picture></body>')
  assert.doesNotMatch(doc,active)
  assert.doesNotMatch(doc,/outside\.invalid|refresh|bad|javascript:|default-src \*/)
  assert.equal(doc.match(/Content-Security-Policy/g).length,1)
  for (const directive of ['default-src','script-src','connect-src','img-src','font-src','form-action','base-uri','object-src','frame-src'])
    assert.ok(doc.includes(directive + " 'none'"),directive)
  assert.match(doc,/<a>可见链接文字<\/a><a>锚点<\/a><img alt="替代文字">/)
  assert.match(doc,/<button type="button" disabled>确定<\/button>/)
})

test('preview strips CSS resource functions, imports, escape sequences, and linked style breakouts',() => {
  const attacks = [
    'url(/bad)', 'u/**/rl("/bad")', 'u\\72l(/bad)', 'URL ("/bad")',
    'image-set("/bad" 1x)', '-webkit-image-set("/bad" 2x)', 'src("/bad")',
    'cross-fade(url(/bad),red)', 'attr(data-bad url)', 'paint(bad)', 'expression(bad())',
    'url(data:bad)', 'var(--missing,url(//bad))'
  ]
  const properties = attacks.map(value => 'background:' + value).join(';')
  const css = '@import "https://bad"; @font-face{font-family:x;src:url(/bad)}' +
    'p{color:green;' + properties + ';--image:url(/bad);behavior:url(/bad);display:grid}' +
    '</style><script>bad()</script><style>'
  const doc = render('<link rel="stylesheet" href="styles.css"><style>@import "/bad";body{color:blue}</style>' +
    '<p style=\'' + properties + ';padding:2px\'>ok</p>',[{name:'pages/styles.css',text:css}])
  assert.doesNotMatch(doc,/bad|@import|@font-face|image-set|expression|url\s*\(|behavior/i)
  assert.doesNotMatch(doc,active)
  assert.match(doc,/color:green;display:grid;/)
  assert.match(doc,/color:blue;/)
  assert.match(doc,/style="padding:2px;"/)
})

test('preview does not round-trip malformed tags, event attributes or quoted delimiters',() => {
  const doc = render('<!-- <script>bad()</script> --><p title="a > b" onClick="bad()">' +
    '3 < 5 &amp; 7 > 2</p><div class="x&quot;><img src=bad>" style="color:red">' +
    '<x-card is="bad"><em>内容</em></x-card></div><sCrIpT>unfinished')
  assert.match(doc,/<p title="a &gt; b">3 &lt; 5 &amp; 7 &gt; 2<\/p>/)
  assert.match(doc,/<em>内容<\/em>/)
  assert.doesNotMatch(doc,/<img|<x-card|<script|onClick|unfinished/)
  assert.match(doc,/&quot;&gt;&lt;img/)
  assert.ok(doc.endsWith('</body></html>'))
})

test('preview bounds input size, CSS volume, tag count and nesting without fetching fallback resources',() => {
  for (const text of [null,'x'.repeat(192*1024+1),'<i>'.repeat(97),'<br>'.repeat(6001),'<div title="' + 'x'.repeat(9000) + '">']) {
    const doc = render(text)
    assert.match(doc,/已停止静态预览/)
    assert.ok(doc.length < 1024)
    assert.doesNotMatch(doc,active)
  }
  const link = '<link rel=stylesheet href="x.css">'
  const css = {name:'pages/x.css',text:'p{display:block}'}
  assert.equal(render(link.repeat(60),[css]).match(/<style>/g).length,32)
  assert.doesNotMatch(render(link,[{...css,text:css.text+' '.repeat(192*1024)}]),/<style/)
  assert.doesNotMatch(render(link,[css,...Array(64).fill(null)]),/<style/)
  assert.equal(render(link.repeat(4),[{...css,text:css.text+' '.repeat(100*1024)}]).match(/<style>/g).length,2)
  assert.doesNotMatch(render('<style>p{grid-template-columns:repeat(999999,1fr)}</style>'),/repeat/)
})
