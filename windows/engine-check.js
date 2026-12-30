import {join} from 'node:path'
import {mkdirSync,mkdtempSync,realpathSync,writeFileSync,readFileSync} from 'node:fs'
import {pathToFileURL} from 'node:url'
import assert from 'node:assert/strict'
import {release} from 'node:os'

assert.equal(process.platform,'win32')
assert.equal(process.env.GITHUB_ACTIONS,'true')
const local=realpathSync.native(mkdtempSync(join(process.env.RUNNER_TEMP,'win-eng-')))
process.env.LOCALAPPDATA=local
const project=join(local,'测试 工程')
mkdirSync(project)
mkdirSync(join(local,'UniAIWebUI-Next'))
const load=name=>import(pathToFileURL(join(process.argv[2],'app','src',name+'.js')))
const {prepareInstallation}=await load('installation')
prepareInstallation()
const {chooseProject}=await load('executor/files')
const {scratch}=await load('executor/project-snapshot')
const {prepareTools,captured,selectBackend,probeCodex}=await load('windows/process')
const {install}=await load('windows/native')
const signal=AbortSignal.timeout(180000)
const primary=chooseProject(project)
console.log('Windows version',release())
const task=scratch(primary)
try{
  const tools=prepareTools(task.base)
  writeFileSync(join(task.work,'package.json'),JSON.stringify({name:'test',version:'1.0.0',scripts:{test:'node test.js'}}))
  writeFileSync(join(task.work,'test.js'),"require('node:fs').writeFileSync('result.txt','TaskOK'); console.log('npm task done')")
  const options=await selectBackend(task.base,'node',[join(tools,'npm','bin','npm-cli.js'),'--offline','--ignore-scripts','run','test'],{},signal)
  const version=await captured({...options,args:['node','--version']},signal)
  console.log('Windows node',version.exitCode,version.stdout.slice(0,130),version.stderr.slice(0,350))
  const result=await captured(options,signal)
  console.log('Windows npm',result.exitCode,result.stdout.slice(0,300),result.stderr.slice(0,600))
  assert.ok(result.ok)
  assert.equal(readFileSync(join(task.work,'result.txt'),'utf8'),'TaskOK')
  console.log('PASS AppContainer runs Node and npm in the task tree')
}finally{task.drop()}
const probe=scratch(primary)
try{
  await install('codex',{download:true,signal})
  prepareTools(probe.base,{npm:false})
  const result=await probeCodex(probe.base,signal)
  console.log('Codex MXC check',result.ok,result.exitCode,result.stdout?.slice(0,240),result.stderr?.slice(0,550))
  if(!result.ok)assert.match(result.stderr,/mxc|psec|not available|not supported|process.?container/i)
  console.log('PASS Codex MXC capability check')
}finally{probe.drop()}
