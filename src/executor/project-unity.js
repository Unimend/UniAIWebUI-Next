import {dirname,join} from 'node:path'
import {readFileSync,readdirSync,writeFileSync} from 'node:fs'
import {check,directory,windows} from '../common.js'
import {info} from './files.js'

// Compile C# against the matching locally installed Unity references. This
// never starts Unity, resolves packages, imports assets or runs editor hooks.
export function unityJob(ctx,snapshot) {
  const versionFile=join(ctx.work,'ProjectSettings/ProjectVersion.txt')
  check(info(versionFile)?.isFile(),'需要包含 ProjectSettings/ProjectVersion.txt 的 Unity 工程')
  const version=/^m_EditorVersion:\s*(\d{4}\.\d+\.\d+[abfp]\d+(?:c\d+)?)\s*$/m.exec(readFileSync(versionFile,'utf8'))?.[1]
  check(version,'无法确认 Unity 编辑器版本')
  const root=windows?join(process.env.ProgramFiles,'Unity','Hub','Editor',version,'Editor','Data'):join('/Applications/Unity',version,'Unity.app/Contents')
  check(info(root)?.isDirectory(),'需要安装与工程匹配的 Unity '+version)
  directory(root)
  const candidates=[root,join(root,'Resources/Scripting'),...(windows?[join(root,'Tools')]:[])]
  const runtime=candidates.find(dir=>
    info(join(dir,'DotNetSdkRoslyn/csc.dll'))?.isFile()&&info(join(dir,windows?'NetCoreRuntime/dotnet.exe':'NetCoreRuntime/dotnet'))?.isFile())
  check(runtime,'未找到与工程匹配的 Unity Roslyn 编译器')
  const targets=[...snapshot.files.values()].map(([name])=>name).filter(path=>path.startsWith('Assets/')&&path.endsWith('.cs'))
  check(targets.length>0,'工程 Assets 下没有可检查的 C# 源码')
  check(targets.every(n=>!n.includes('"')),'C# 文件名包含不支持的引号')
  const lib=candidates.find(dir=>info(join(dir,'Managed/UnityEngine'))?.isDirectory()&&info(join(dir,'NetStandard/ref/2.1.0/netstandard.dll'))?.isFile())
  check(lib,'匹配的 Unity 安装缺少编译引用')
  const managed=join(lib,'Managed'),modules=join(managed,'UnityEngine')
  const core=join(lib,'NetStandard/ref/2.1.0/netstandard.dll')
  for(const dir of [dirname(core),modules])directory(dir)
  check(info(core)?.isFile(),'匹配的 Unity 安装缺少 .NET Standard 2.1')
  const refs=[core,
    ...readdirSync(modules).filter(n=>/^Unity(?:Engine|Editor)\.[\w.]+\.dll$/.test(n)).map(n=>join(modules,n))]
  const [major,minor]=version.split('.')
  const symbol='UNITY_'+major+'_'+minor
  const lines=['-nologo','-target:library','-nostdlib+','-langversion:9.0','-deterministic+',
    '-define:UNITY_EDITOR,'+(windows?'UNITY_EDITOR_WIN,UNITY_STANDALONE_WIN,':'UNITY_EDITOR_OSX,UNITY_STANDALONE_OSX,')+symbol+','+symbol+'_OR_NEWER',
    '-out:"'+join(ctx.base,'tmp','scripts.dll')+'"',
    ...refs.map((path,i)=>'-reference:"'+(windows?join(ctx.base,'tools','unity','ref-'+i+'.dll'):path)+'"'),...targets.map(path=>'"./'+path+'"')]
  writeFileSync(join(ctx.base,'tmp','unity.rsp'),lines.join('\n')+'\n',{mode:0o600,flag:'wx'})
  return {kind:'unity',unity:{root,runtime,version,refs,total:targets.length}}
}
