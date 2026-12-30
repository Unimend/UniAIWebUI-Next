import {join,relative} from 'node:path'
import {copyFileSync} from 'node:fs'
import {check,directory} from '../common.js'
import {prepareTools,selectBackend,captured,copyTool,trustedFile} from './process.js'
import {stageRegistry} from './registry.js'
import {gitJob} from './git.js'

async function compile(base,{root,runtime,refs},signal){
  directory(root)
  const tools=prepareTools(base,{node:false,npm:false})
  const compiler=join(tools,'unity')
  for(const name of ['DotNetSdkRoslyn','NetCoreRuntime']){
    copyTool(join(runtime,name),join(compiler,name))
    signal?.throwIfAborted()
  }
  // Only the matching vendor compiler and required public references,
  // never a project-local compiler, plugin, solution or editor hook.
  for(const path of refs){
    const key=relative(root,path)
    check(!key.startsWith('..'),'未能匹配 Unity 引用')
    copyFileSync(trustedFile(path),join(compiler,'ref-'+refs.indexOf(path)+'.dll'))
  }
  const env={DOTNET_CLI_HOME:join(base,'home'),DOTNET_CLI_TELEMETRY_OPTOUT:'1',DOTNET_MULTILEVEL_LOOKUP:'0',
    DOTNET_ROOT:join(compiler,'NetCoreRuntime'),DOTNET_EnableDiagnostics:'0',COMPlus_EnableDiagnostics:'0',DOTNET_SYSTEM_GLOBALIZATION_INVARIANT:'1'}
  const args=[join(compiler,'DotNetSdkRoslyn','csc.dll'),'-noconfig','@'+join(base,'tmp','unity.rsp')]
  return captured(await selectBackend(base,'unity',args,env,signal),signal,90000)
}

export async function windowsJob(base,job,signal){
  const {kind,online}=job
  check(!online||kind==='install','仅单次授权的依赖安装可联网')
  signal?.throwIfAborted()
  if(kind==='git-diff'||kind==='git-status')return gitJob(base,job,signal)
  if(kind==='unity')return compile(base,job.unity,signal)
  check(['install','test','build'].includes(kind),'未列出的工程操作')
  if(online)await stageRegistry(base,signal)
  signal?.throwIfAborted()
  const tools=prepareTools(base)
  const args=[join(tools,'npm','bin','npm-cli.js'),'--offline','--ignore-scripts','--no-audit','--no-fund','--loglevel=warn',
    ...(kind==='install'?['ci','--install-links']:['run',kind])]
  const spec=await selectBackend(base,'node',args,{},signal)
  const result=await captured(spec,signal,kind==='install'?150000:90000)
  if(kind==='test'&&result.backend==='Windows AppContainer')result.backend+=' · Node 内置测试默认共用一个沙箱内进程'
  if(!result.ok&&!online&&kind==='install'&&/ENOTCACHED/.test(result.stderr))result.reason='离线副本中没有锁定依赖，请在工程工具中单独确认一次联网安装。'
  return result
}
