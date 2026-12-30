import {spawnSync} from 'node:child_process'
import {mkdirSync,mkdtempSync,readFileSync,readdirSync} from 'node:fs'
import {join} from 'node:path'
import vm from 'node:vm'

function node(...argv){
  const args=process.platform==='win32'?['--import=./windows/source-scope.js',...argv]:argv
  const result=spawnSync(process.execPath,args,{stdio:'inherit',windowsHide:true})
  if(result.error)throw result.error
  if(result.status!==0)process.exit(result.status??1)
}
const mode=process.argv[2]
if(mode==='test'||mode==='portable'){
  // Only the portable test suite can run in the copy. Mac-specific tests
  // require Mac permissions, IPC and/or native tools not present in an app.
  if(mode==='portable'||process.platform==='win32'){
    const suite=['commands','markdown','outputs-ui','preview','project-memory','windows-engine']
    console.log('Windows portable suite · '+suite.join(', '))
    node('--test','--test-concurrency=2','--test-reporter=spec',...suite.map(s=>'test/desk/'+s+'.test.js'))
  }else node('--test','test/*.test.js','test/desk/*.test.js')
}else if(mode==='build'){
  // Rehearse packaging the exact application source set without installing an
  // SDK, fetching components, compiling the native host or replacing the app.
  mkdirSync('dist',{recursive:true})
  const out=mkdtempSync(join('dist','source-'))
  node('windows/pack.js',join(out,'payload'))
  const root=join(out,'payload','app')
  const scripts=readdirSync(root,{recursive:true}).filter(p=>p.endsWith('.js')||p.endsWith('.mjs'))
  for(const path of scripts)new vm.SourceTextModule(readFileSync(join(root,path),'utf8'),{identifier:path})
  console.log('PASS Windows app source build · '+scripts.length+' modules · '+out+' · 不含桌面 EXE')
}else throw new Error('Expected test, portable or build')
