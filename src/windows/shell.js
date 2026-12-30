import {execFile,spawn} from 'node:child_process'
import {promisify} from 'node:util'
import {join} from 'node:path'
import {check} from '../common.js'
const win=process.env.SystemRoot
const pwsh=join(win,'System32','WindowsPowerShell','v1.0','powershell.exe')
const run=(code,options)=>promisify(execFile)(pwsh,['-NoLogo','-NoProfile','-NonInteractive','-STA','-Command',code],
  {windowsHide:true,timeout:180000,...options})

// All commands are constant. Neither user paths nor OAuth parameters
// are interpolated as shell source or passed on a command line.
export async function pickFolder(){
  const {stdout}=await run([
    "$ErrorActionPreference='Stop'",
    "Add-Type -AssemblyName System.Windows.Forms",
    "[System.Windows.Forms.Application]::EnableVisualStyles()",
    "$d=New-Object System.Windows.Forms.FolderBrowserDialog",
    "$d.ShowNewFolderButton=$true",
    "if ($d.ShowDialog() -eq 'OK') { [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($d.SelectedPath)) }"
  ].join('\n'))
  return stdout.trim()?{path:Buffer.from(stdout.trim(),'base64').toString('utf8')}:{cancelled:true}
}
export async function openLogin(official){
  check(new URL(official).protocol==='https:','登录地址无效')
  await run("$ErrorActionPreference='Stop'\n[void][Diagnostics.Process]::Start($env:UNIAI_OFFICIAL_PAGE)",
    {timeout:12000,env:{...process.env,UNIAI_OFFICIAL_PAGE:official}})
}
export function reveal(path,select=false){
  check(/^[A-Za-z]:\\/.test(path),'请选择本机文件')
  return new Promise((resolve,reject)=>{
    const child=spawn(join(win,'explorer.exe'),select?['/select,',path]:[path],{stdio:'ignore',windowsHide:true})
    child.once('error',reject)
    child.once('spawn',()=>{child.unref();resolve()})
  })
}
