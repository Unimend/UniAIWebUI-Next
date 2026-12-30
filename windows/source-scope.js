// Keep the repository's checks independent of the desktop installation.
// An AppContainer redirects LOCALAPPDATA to a virtual profile. This
// disposable profile exists only during portable checks or source assembly.
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'

if(process.platform==='win32'){
  const folder=mkdtempSync(join(process.env.UNIAI_CHECK_TEMP||tmpdir(),'source-'))
  process.env.LOCALAPPDATA=folder
  process.once('exit',()=>{rmSync(folder,{force:true,recursive:true})})
}
