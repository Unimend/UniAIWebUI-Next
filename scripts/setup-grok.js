// Opt-in, installation-local setup only. No shell installer, PATH, login or
// change to an existing executable. Nothing here is called from the Web.
import {lstatSync,mkdirSync,mkdtempSync,linkSync,realpathSync,rmSync,unlinkSync,renameSync} from 'node:fs'
import {join} from 'node:path'
import {downloadGrok,extractGrok} from './grok-download.js'
import {privateDirectory,programDirectory} from '../src/installation.js'
import {grokHost,grokRuntime,verifyHostTree} from '../src/providers/grok-runtime.js'
import {createNativeRoot} from '../src/providers/native-isolation.js'
import {AcpSession} from '../src/providers/acp.js'
import {INSTALL,check} from '../src/common.js'
import {grokPath,grokVersion,verifyGrokInstall,startHost} from '../src/providers/native-host.js'

process.umask(0o077)
check(process.platform==='darwin' && process.arch==='arm64','目前仅支持 Apple 芯片 Mac')
check(process.argv.length===2,'安装仅接受固定的官方版本')
let dir=INSTALL
for(const name of ['UniAI-Runtime','grok',grokVersion]) {
  dir=join(dir,name)
  if (!lstatSync(dir,{throwIfNoEntry:false})) mkdirSync(dir,{mode:0o700})
  if (name==='UniAI-Runtime') { programDirectory(dir); continue }
  const st=lstatSync(dir)
  check(st.isDirectory() && st.uid===process.getuid() && !(st.mode & 0o077) && realpathSync(dir)===dir,
    '安装目录需要私有权限且不应为链接')
}
if (!lstatSync(grokPath,{throwIfNoEntry:false})) {
  const temp=mkdtempSync(join(dir,'install-'))
  try {
    const candidate=join(temp,'grok')
    console.log('正在下载 X.AI 签名的 Grok CLI '+grokVersion+'，不更改系统命令。')
    await extractGrok(await downloadGrok(temp),candidate)
    linkSync(candidate,grokPath)
    unlinkSync(candidate)
  } finally {rmSync(temp,{recursive:true,force:true})}
}
verifyGrokInstall(grokPath)
// Initialize the signed launcher once with a blank, network-disabled
// profile. The installation never reads an enrolled account or user home.
for(const folder of ['host','host/.grok','host/.grok/runtime'])privateDirectory(join(dir,folder),true)
if (!lstatSync(grokHost,{throwIfNoEntry:false})) {
  const scratch=mkdtempSync('/private/tmp/uniai-grok-setup-')
  try {
    const blank=createNativeRoot({zone:'test',root:scratch,client:'grok',project:'subscription',role:'account'})
    const acp=new AcpSession(startHost(blank,blank,'connect',{offline:true}))
    try { await acp.initialize('grok') } finally { acp.close() }
    const candidate=grokRuntime(blank)
    check(!lstatSync(grokHost,{throwIfNoEntry:false}),'后台组件已存在，请重新检查。')
    renameSync(candidate.root,grokHost)
  } finally {rmSync(scratch,{recursive:true,force:true})}
}
verifyHostTree(grokHost)
console.log('Grok CLI '+grokVersion+' 已核签。请在「订阅登录」中独立登录。')
