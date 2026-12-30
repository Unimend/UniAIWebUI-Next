import test from 'node:test'
import assert from 'node:assert/strict'
import {existsSync,linkSync,mkdtempSync,realpathSync,rmSync,symlinkSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {DESK} from '../../src/common.js'
import {deskLayout,prepareDesk} from '../../src/desk/layout.js'

function sample(t) {
  const base=mkdtempSync(join(realpathSync(tmpdir()),'uniai-layout-'))
  t.after(()=>rmSync(base,{recursive:true,force:true}))
  return {UNIAI_DESK_ROOT:join(base,'runtime'),UNIAI_PRACTICE_ROOT:join(base,'practice')}
}
test('日常与临时数据不共用目录，拒绝单独指定、跨根、别名和链接',t=>{
  const a=sample(t),b=sample(t)
  assert.equal(deskLayout({}).deskRoot,DESK)
  const layout=deskLayout(a)
  assert.equal(layout.deskRoot,a.UNIAI_DESK_ROOT)
  for (const other of [
    {UNIAI_DESK_ROOT:a.UNIAI_DESK_ROOT},{UNIAI_PRACTICE_ROOT:a.UNIAI_PRACTICE_ROOT},
    {...a,UNIAI_DESK_ROOT:DESK},{...a,UNIAI_PRACTICE_ROOT:b.UNIAI_PRACTICE_ROOT},
    {...a,UNIAI_DESK_ROOT:a.UNIAI_DESK_ROOT+'/../runtime'},{...a,UNIAI_PRACTICE_ROOT:a.UNIAI_DESK_ROOT}
  ]) assert.throws(()=>deskLayout(other))
  symlinkSync(layout.base,layout.practiceRoot)
  assert.throws(()=>deskLayout(a))
  assert.equal(existsSync(layout.deskRoot),false)
})
test('拒绝与其他路径共享数据库或指向其他目录的日志文件',t=>{
  for (const method of [symlinkSync,linkSync]) {
    const layout=deskLayout(sample(t))
    prepareDesk(layout)
    const file=join(layout.base,'blank')
    writeFileSync(file,'')
    method(file,join(layout.deskRoot,method===linkSync?'desk.sqlite':'service.log'))
    assert.throws(()=>prepareDesk(layout))
  }
})
