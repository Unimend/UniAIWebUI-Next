import {dirname,join} from 'node:path'
import {existsSync} from 'node:fs'
import {check,LOCAL} from '../common.js'
import {component,ensureComponent,verifiedComponent} from './components.js'
const folder=join(dirname(LOCAL),'components')
export const install=(client,options)=>ensureComponent(folder,client,options)
export const binary=client=>verifiedComponent(folder,client)
export const present=client=>existsSync(component(folder,client))

// Use the client's own profile and temp paths. Do not inherit system/user
// providers, credentials, developer tools, shell setup, or desktop cookies.
export function nativeSpec(profile,env,cwd,args,action){
  const {client,xdg,tmp}=profile
  const system=process.env.SystemRoot
  check(process.platform==='win32' && process.arch==='x64' && /^[A-Za-z]:\\/.test(system),'Windows 运行环境无效')
  delete env.CFFIXED_USER_HOME
  Object.assign(env,{SystemRoot:system,WINDIR:system,PATH:client==='gemini' && action==='login' ? '' : join(system,'System32'),
    USERPROFILE:env.HOME,APPDATA:join(xdg,'config'),LOCALAPPDATA:join(xdg,'data'),
    TEMP:tmp,TMP:tmp,LANG:'en_US.UTF-8',...(client==='gemini'?{AGY_CLI_FORCE_FILE_TOKEN_STORAGE:'1'}:{})})
  return {binary:binary(client),env,cwd,args}
}
