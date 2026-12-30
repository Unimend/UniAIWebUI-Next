import test from 'node:test'
import assert from 'node:assert/strict'
import {interactiveDocument,previewDocument} from '../../web/desk/preview.js'

const render=(html,files)=>interactiveDocument('site/index.html',html,files)
const active=/<(?:script|link|base|form|iframe|object|embed|svg|math|template|audio|video|source|applet)\b|\s(?:on[a-z]+|href|src|srcset|action|formaction|formtarget|ping|target|srcdoc|autofocus|contenteditable|accesskey|download|popover|popovertarget)\s*=/i

test('交互模式保留原生输入、关联标签、单选分组、选项及折叠，不保留账号字段和提交行为',()=>{
  const source='<form action="/write" method="post" autocomplete="on">'+
    '<label for="who">称呼</label><input id="who" name="person" value="小鱼" placeholder="写点文字" maxlength="40" autofocus>'+
    '<input type="checkbox" checked><input type="range" min="0" max="20" step="2" value="4">'+
    '<input type="radio" name="uni-route" checked><input type="radio" name="uni-route">'+
    '<select name="choice"><optgroup label="冷色"><option>青色</option><option selected>蓝色</option></optgroup></select>'+
    '<textarea rows="3" cols="24">首行\n&lt;片段&gt;</textarea>'+
    '<details open><summary>简介</summary><div>内容</div></details>'+
    '<input type="hidden" value="secret1"><input type="password" value="secret2">'+
    '<input type="file"><input type="image" src="invalid"><input type="submit">'+
    '<button formaction="bad" onclick="bad()" type="submit">发送</button></form>'
  const doc=render(source)
  assert.deepEqual(doc.pages,['site/index.html'])
  assert.equal(doc.controls,8)
  assert.doesNotMatch(doc.html,active)
  assert.doesNotMatch(doc.html,/secret|\/write|file"|submit"|password"|name="person"|autocomplete="on"|invalid|bad/)
  assert.match(doc.html,/<label for="uni-0-user-who">称呼<\/label><input [^>]+type="text"[^>]+id="uni-0-user-who"/)
  assert.match(doc.html,/placeholder="写点文字" maxlength="40"/)
  assert.match(doc.html,/type="checkbox" checked/)
  assert.match(doc.html,/type="range" value="4" min="0" max="20" step="2"/)
  assert.equal(doc.html.match(/type="radio" name="uni-0-group-0"/g).length,2)
  assert.match(doc.html,/<option selected>蓝色<\/option>/)
  assert.match(doc.html,/<textarea [^>]*rows="3" cols="24">首行\n&lt;片段&gt;<\/textarea>/)
  assert.match(doc.html,/<details open=""><summary>简介<\/summary>/)
  assert.match(doc.html,/<button type="button" disabled>发送<\/button>/)
  assert.doesNotMatch(previewDocument('site/index.html',source),/<(?:input|textarea|select|label)\b/)
})

test('可达页的同版本相对链接和目标由固定单选控件切换，CSS 与用户控件 ID 按页隔离',()=>{
  const page='<html lang="zh"><head><link rel="stylesheet" href="../common.css"></head>'+
    '<body class="day"><section id="目录">摘要</section><a href="#%E7%9B%AE%E5%BD%95">目录</a>'+
    '<a href="../info/%E8%AF%A6%E6%83%85.html?v=2">详情</a>'+
    '<a href="../info/详情.html#end">尾部</a></body></html>'
  const files=[
    {name:'common.css',text:'html,body { color:red } #目录{display:grid}a:hover{color:orange} @media (max-width:400px){body{margin:0}}'},
    {name:'info/详情.html',text:'<style>body{color:green}</style><div id="目录">简介</div>'+
      '<a href="../site/index.html">返回</a><article id="end">结束</article>'},
    {name:'unused.html',get text(){throw new Error('unreachable page')}},
    {name:'site/unused.css',get text(){throw new Error('unreferenced stylesheet')}}
  ]
  const doc=render(page,files)
  assert.deepEqual(render(page,files),doc)
  assert.deepEqual(doc.pages,['site/index.html','info/详情.html'])
  assert.deepEqual([doc.links,doc.fragments,doc.skipped],[2,2,0])
  assert.doesNotMatch(doc.html,active)
  assert.match(doc.html,/<nav aria-label="同版本页面">/)
  assert.match(doc.html,/<label data-uni-link role="link" for="uni-1-top">详情<\/label>/)
  assert.match(doc.html,/<label data-uni-link role="link" for="uni-0-top">返回<\/label>/)
  assert.match(doc.html,/<label data-uni-link role="link" for="uni-fragment-2">尾部<\/label>/)
  assert.match(doc.html,/<input name="uni-route" type="radio" id="uni-fragment-2"[^>]*><article id="uni-1-user-end">结束/)
  assert.match(doc.html,/@scope \(#uni-0-view\)\{uni-root,uni-body\{color:red;\}#uni-0-user-目录\{display:grid;\}/)
  assert.match(doc.html,/@scope \(#uni-1-view\)\{uni-body\{color:green;\}/)
  assert.match(doc.html,/@media \(max-width:400px\)\{uni-body\{margin:0;/)
  assert.equal(doc.html.match(/<input name="uni-route"[^>]* checked>/g).length,1)
  assert.equal(doc.html.match(/Content-Security-Policy/g).length,1)
  assert.equal(doc.html.match(/<body>/g).length,1)
})

test('链接缺失、重复、越界或需要网络时原文字保留为不可导航，歧义片段不生成跳转控件',()=>{
  const bad=['https://host.invalid/a.html','//host.invalid/a.html','/a.html','../../a.html',
    '../%2e%2e/a.html','..%2fa.html','file:///a.html','..\\a.html','javascript:now()',
    'data:text/html,bad','../%zz.html','../missing.html','../removed.html','../ambiguous.html',
    '#absent','#dupe','#%zz','../common.css']
  const files=[{name:'a.html',get text(){throw new Error('outside reference')}},
    {name:'removed.html',text:null},{name:'ambiguous.html',text:'ambiguous-first'},{name:'ambiguous.html',text:'ambiguous-second'},
    {name:'common.css',get text(){throw new Error('not a stylesheet link')}}]
  const raw='<h1 id=dupe>一</h1><p id=dupe>二</p>'+bad.map(href=>'<a href="'+href+'" target="_top" ping="now()">仍可见</a>').join('')
  const doc=render(raw,files)
  assert.deepEqual([doc.links,doc.fragments,doc.skipped],[0,0,bad.length])
  assert.deepEqual(doc.pages,['site/index.html'])
  assert.equal(doc.html.match(/仍可见/g).length,bad.length)
  assert.doesNotMatch(doc.html,active)
  assert.doesNotMatch(doc.html,/host\.invalid|data:text|javascript:|now\(\)|ambiguous-first|ambiguous-second|uni-fragment-/)
})

test('每个页面只接收清洗过的样式和属性，源策略、主动内容、伪造路由与外部资源不进入预览',()=>{
  const doc=render('<a href=other.html>下一页</a><input type=checkbox name=uni-route id=uni-0-top checked>'+
    '<label for="uni-0-top">状态</label><article data-uni-link data-uni-point=1 id=x>文本</article>',[
    {name:'site/other.html',text:'<meta http-equiv="refresh" content="0;url=evil"><base href="//evil">'+
      '<link rel=stylesheet href="../a.css"><iframe srcdoc="evil"></iframe><object data=evil></object>'+
      '<form action="evil"><input type=file><input type=image src="evil"><button popovertarget="evil" formaction=evil>无效</button></form>'+
      '<button onClick="evil()" accesskey="c">按钮</button><select onchange="evil()"><option>可选</option></select>'+
      '<textarea onfocus="evil()"><img src=x>仅文字</textarea><details ontoggle="evil()"><summary>展开</summary></details>'+
      '<script>evil()</script><style>@import "evil";x{background:url(evil)}</style><svg><a href="evil"></a></svg>'},
    {name:'a.css',text:'h1 {color:teal;background:url("evil")} div{background:image-set("evil" 1x)} </style><script>evil()</script>'}
  ])
  assert.equal(doc.pages.length,2)
  assert.doesNotMatch(doc.html,/<(?:script|base|iframe|form|img|svg)\b|evil|onfocus=|onchange=|ontoggle=|@import|image-set|data-uni-point/i)
  assert.match(doc.html,/&lt;img src=x&gt;仅文字/)
  assert.equal(doc.html.match(/id="uni-0-top"/g).length,1)
  assert.match(doc.html,/<label for="uni-0-user-uni-0-top">状态/)
  assert.match(doc.html,/color:teal;/)
  for (const key of ['default-src','script-src','connect-src','img-src','font-src','form-action','base-uri','object-src','frame-src']) {
    assert.ok(doc.html.includes(key+" 'none'"))
  }
})

test('页面、原生控件、链接、样式和嵌套设有总预算，拒绝格式错误的主文档',()=>{
  for (const raw of [undefined,'<textarea>x</textarea>'.repeat(257),'<input>'.repeat(257),
    '<div>'.repeat(97),'<br>'.repeat(6001),'字'.repeat(192*1024+1),'\ud800']) {
    const doc=render(raw)
    assert.match(doc.html,/已停止交互预览/)
    assert.equal(doc.pages.length,0)
    assert.doesNotMatch(doc.html,active)
  }
  const files=Array.from({length:10},(_,i)=>({name:'site/'+i+'.html',text:'<style>p{color:red}</style>'.repeat(5)}))
  const many=render(files.map((_,i)=>'<a href="'+i+'.html">链接</a>').join(''),files)
  assert.equal(many.pages.length,8)
  assert.equal(many.links,7)
  assert.equal(many.skipped,3)
  assert.equal(many.html.match(/color:red;/g).length,32)
  const repeated=render('<div id=a>目标</div>'+'<a href="#a">定位</a>'.repeat(520))
  assert.equal(repeated.fragments,512)
  assert.equal(repeated.skipped,8)
  assert.equal(repeated.html.match(/id="uni-fragment-1"/g).length,1)
})

test('页首和旧式命名锚点复用无脚本的选择状态，原单选组不会控制切页',()=>{
  const doc=render('<body id=top><input type=radio name=uni-route checked>'+
    '<a href="#top">返回</a><a href="#legacy">旧锚点</a><a name="legacy">位置</a></body>')
  assert.deepEqual([doc.pages.length,doc.fragments,doc.skipped],[1,2,0])
  assert.match(doc.html,/for="uni-0-top">返回/)
  assert.match(doc.html,/for="uni-fragment-1">旧锚点/)
  assert.equal(doc.html.match(/id="uni-0-top"/g).length,1)
  assert.doesNotMatch(doc.html,/\sname="legacy"/)
  assert.match(doc.html,/type="radio" name="uni-0-group-0" checked/)
  assert.doesNotMatch(doc.html,active)
})
