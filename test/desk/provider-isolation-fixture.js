import {mkdirSync,mkdtempSync,realpathSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'

// All client state lives below this newly created, private test directory.
export function fixture(t,extra={}) {
  const base=mkdtempSync(join(realpathSync(tmpdir()),'uniai-private-client-'))
  t.after(()=>rmSync(base,{recursive:true,force:true}))
  const root=join(base,'ledger')
  mkdirSync(root,{mode:0o700})
  return {zone:'test',root,client:'gemini',project:'project-1',role:'manager',...extra}
}
export const blocked=error=>error.notDispatched===true && error.isolationBlocked===true && !error.nativeInvalid
