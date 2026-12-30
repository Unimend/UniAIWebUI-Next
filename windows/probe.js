// Disposable GitHub-hosted Windows runner only. No credentials, model calls or project data.
import {mkdtempSync,mkdirSync,realpathSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {spawnSync} from 'node:child_process'
import {ensureComponent,specs} from '../src/windows/components.js'
if(process.platform!=='win32'||process.env.GITHUB_ACTIONS!=='true')throw Error('Use a clean Windows hosted runner')
const root=realpathSync.native(mkdtempSync(join(tmpdir(),'uniai-probe-')))
const sys=process.env.SystemRoot
for(const client of Object.keys(specs)){
  try{
    const exe=await ensureComponent(join(root,'tools'),client,{download:true})
    const cwd=join(root,client)
    mkdirSync(cwd)
    const env={SystemRoot:sys,WINDIR:sys,PATH:join(sys,'System32'),TEMP:cwd,TMP:cwd,HOME:cwd,USERPROFILE:cwd,
      LOCALAPPDATA:cwd,APPDATA:cwd,CODEX_HOME:cwd,GROK_HOME:cwd,GROK_STORAGE_MODE:'local',
      GROK_DISABLE_API_KEY_AUTH:'1',GROK_DISABLE_AUTOUPDATER:'1',GROK_TELEMETRY_ENABLED:'false'}
    const exec=(args)=>spawnSync(exe,args,{env,cwd,encoding:'utf8',windowsHide:true,timeout:35000})
    const v=exec(['--version'])
    console.log(client,'version',v.status, (v.stdout+v.stderr).match(/\d+\.\d+\.\d+[-.a-z0-9]*/i)?.[0]??'unknown')
    const args=client==='codex'?['--no-daemon','-c','cli_auth_credentials_store="file"','login','status']:
      client==='gemini'?['--no-server','login','--status']:['--no-auto-update','--storage-mode','local','about','--json']
    const r=exec(args)
    let info
    if(client==='grok'){
      try{
        const x=JSON.parse(r.stdout)
        info=[x.cliVersion,x.latestStatus,x.userEmail===null]
      }catch{info='no valid status'}
    }
    console.log(client,'empty profile',r.status,/not (?:logged|signed) in|not authenticated|unauthenticated|no credentials/i.test(r.stdout+r.stderr),info??'')
    if(r.error)throw r.error
    if(client==='gemini'){
      const options=exec(['--no-server','acp','--help'])
      console.log('acp supports sandbox',options.status,(options.stdout+options.stderr).includes('--sandbox'))
    }
    if(client==='codex'){
      const options=exec(['--no-daemon','app-server','--stdio','--help'])
      console.log('app-server accepts stdin',options.status)
    }
  }catch(e){
    console.log(client,'verification failed',e.message.slice(0,200))
    process.exitCode=1
  }
}
