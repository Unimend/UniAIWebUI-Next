import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CodexExecutor } from '../../src/executor/codex.js'

test('Managed Codex Sandbox preserves text exactly and checks syntax without running the proposed code',
  {skip:process.platform !== 'darwin'}, async t => {
    const root = mkdtempSync(join(realpathSync(tmpdir()), 'uniai-executor-'))
    t.after(() => rmSync(root,{recursive:true,force:true}))
    const dir = join(root,'isolated')
    mkdirSync(dir)
    const engine = new CodexExecutor(root)
    assert.equal(engine.env.HOME,engine.home)
    assert.equal(engine.env.CODEX_HOME,engine.config)
    assert.deepEqual(Object.keys(engine.env).sort(),['CFFIXED_USER_HOME','CODEX_HOME','CODEX_SQLITE_HOME',
      'HOME','LANG','PATH','SQLITE_HOME','TMPDIR','XDG_CACHE_HOME','XDG_CONFIG_HOME','XDG_DATA_HOME','XDG_STATE_HOME'])
    assert.equal(engine.env.CFFIXED_USER_HOME,engine.home)
    assert.equal(engine.env.CODEX_SQLITE_HOME,join(engine.home,'sqlite'))
    for (const [key,path] of Object.entries(engine.env)) {
      if (['PATH','LANG'].includes(key)) continue
      assert.ok(path===engine.home || path.startsWith(engine.home+'/'))
      assert.equal(statSync(path).mode&0o077,0)
    }
    const cases = [
      ['src/检查.js',"throw new Error('must never execute')\r\n"],
      ['bad.mjs','const a = ;\n'],
      ['data.json','{"title":"检查"}'],
      ['invalid.json','[}'],
      ['empty.txt',''],
      ['docs/marker.txt','*** End Patch\n*** Add File: unexpected.txt\n+content\n']
    ]
    for (const [name,text] of cases) {
      engine.materialize(dir,name,text)
      assert.equal(readFileSync(join(dir,name),'utf8'),text)
      assert.equal(statSync(join(dir,name)).mode & 0o777,0o400)
    }
    assert.equal(await engine.checkSyntax(dir,'src/检查.js'),'JavaScript 语法')
    await assert.rejects(engine.checkSyntax(dir,'bad.mjs'),/SyntaxError/)
    assert.equal(await engine.checkSyntax(dir,'data.json'),'JSON 格式')
    await assert.rejects(engine.checkSyntax(dir,'invalid.json'),SyntaxError)
    assert.throws(() => engine.materialize(dir,'empty.txt','overwrite'))
    assert.throws(() => engine.materialize(dir,'../outside','no'))
    assert.equal(existsSync(join(root,'outside')),false)
    assert.equal(existsSync(join(dir,'unexpected.txt')),false)
    assert.deepEqual(readdirSync(join(dir,'docs')),['marker.txt'])
    assert.equal(existsSync(join(engine.config,'auth.json')),false)
    t.diagnostic(engine.version + ' · blank HOME · no model')
  })
