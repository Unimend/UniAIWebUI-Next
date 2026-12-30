import {spawnSync} from 'node:child_process'
import {dirname} from 'node:path'
import {managedCodex,verifyPayload} from './managed-codex.js'

try {
  const bundle=dirname(dirname(dirname(managedCodex())))
  const checked=verifyPayload(bundle)
  const requirement='anchor apple generic and certificate leaf[subject.OU] = "2DC432GLL2" and identifier "codex"'
  const result=spawnSync('/usr/bin/codesign',['--verify','--strict','-R='+requirement,bundle],{
    env:{PATH:'/usr/bin:/bin',LANG:'C'},timeout:20000,encoding:'utf8'
  })
  if (result.error || result.status!==0) throw new Error('未能核实 macOS 程序签名。请在 macOS 上检查原版组件和签名服务。')
  console.log(JSON.stringify({...checked,signature:'OpenAI · 2DC432GLL2 · codex',verified:true},null,2))
} catch (error) {
  console.error(error.message)
  process.exitCode=1
}
