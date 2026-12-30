// Copied into a new private directory with only a trusted scanner and JSON
// data. No package.json, project test files, build scripts or project modules.
import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {createHash} from 'node:crypto'
import vm from 'node:vm'
import {resourceReport} from './assets.mjs'

const hash=value=>createHash('sha256').update(value).digest('hex')
const body=readFileSync('./manifest.json','utf8')
const {files,sources}=JSON.parse(body)

test('frozen UTF-8 inputs match manifest',()=>{
  assert.ok(Array.isArray(files) && files.length>0 && files.length<=64)
  assert.equal(new Set(files.map(f=>f.name)).size,files.length)
  let bytes=0
  for (const file of files) {
    if (file.hash===null) {
      assert.ok(file.text===null && file.bytes===0)
      continue
    }
    assert.ok(typeof file.text==='string' && file.text.isWellFormed() &&
      hash(file.text)===file.hash && Buffer.byteLength(file.text)===file.bytes)
    bytes+=file.bytes
  }
  assert.ok(bytes<=1024*1024)
})

// SourceTextModule parses static module requests. Never supply a linker,
// instantiate, import or evaluate project code. Dynamic imports are excluded.
function imports(text) {
  if (typeof vm.SourceTextModule!=='function') return null
  try {
    const parsed=new vm.SourceTextModule(text)
    return parsed.moduleRequests?.map(request=>request.specifier)??parsed.dependencySpecifiers
  } catch (error) {
    if (error instanceof SyntaxError) return null
    throw error
  }
}
test('offline static asset inventory',()=>{
  const rows=resourceReport(files,sources,imports)
  assert.equal(rows.length,files.length)
  const report=Buffer.from(JSON.stringify({hash:hash(body),rows})).toString('base64')
  console.log('UNIAI_BUILD_V1 '+report)
})
