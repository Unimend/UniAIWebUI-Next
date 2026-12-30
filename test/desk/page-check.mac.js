import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,writeFileSync,realpathSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {checkPage,closePageChecker} from '../../src/executor/page-check.js'
import {previewProject} from '../../src/executor/project-preview.js'

test('WebKit 在私有预览中实际加载 HTML、脚本和双宽度，能区分手机溢出',async t=>{
  const dir=mkdtempSync(join(realpathSync(tmpdir()),'uniai-webkit-demo-'))
  t.after(async()=>{await closePageChecker();rmSync(dir,{recursive:true,force:true})})
  const {signal}=new AbortController()
  await assert.rejects(checkPage('http://localhost:4397/',signal),/工作台/)
  for(const broken of [false,true]){
    writeFileSync(join(dir,'index.html'),'<meta charset="utf-8"><style>body{margin:0}h1{width:'+(broken?'800px':'100%')+'}</style><h1>船</h1><script src="./main.js"></script>')
    writeFileSync(join(dir,'main.js'),'const b=document.createElement("button");b.textContent="开始";b.onclick=()=>{b.textContent="暂停"};document.body.append(b)')
    const {preview}=await previewProject(dir,{signal,keepPreview:true})
    try{
      const result=await checkPage(preview.url,signal)
      assert.equal(result.ok,!broken,result.output)
      assert.ok(result.metrics.every(x=>x.controls===1 && !x.errors), result.output)
      assert.equal(result.metrics[0].overflow,false)
      assert.equal(result.metrics[1].overflow,broken)
      if(!broken){
        const click=await checkPage(preview.url,signal,[{click:'开始',expect:'暂停'}])
        assert.ok(click.ok && click.metrics.every(r=>r.passed===1 && !r.fault),click.output)
        const wrong=await checkPage(preview.url,signal,[{click:'重置',expect:'暂停'}])
        assert.ok(!wrong.ok && wrong.metrics.every(r=>r.fault===1))
        const mismatch=await checkPage(preview.url,signal,[{click:'开始',expect:'完全看不到的文字'}])
        assert.ok(!mismatch.ok && mismatch.metrics.every(r=>r.fault===3))
      }
    }finally{await preview.close()}
  }
})
