import {basename,isAbsolute,join,normalize} from 'node:path'
import {lstatSync,mkdirSync,readdirSync,readFileSync,realpathSync,writeFileSync} from 'node:fs'
import {check,DESK,LOCAL,ROOT,INSTALL,RUNTIME} from './common.js'

const invalid='工作台目录归属不符。请将软件、运行组件和数据放在同一专用父目录下，勿替换为链接。'
const exists=path=>!!lstatSync(path,{throwIfNoEntry:false})
const marker=join(LOCAL,'.uniai-layout.json')
export const transition=join(INSTALL,'.uniai-maintenance')
export function programDirectory(path) {
  const s=lstatSync(path)
  check(s.isDirectory() && s.uid===process.getuid() && !(s.mode&0o022) && realpathSync(path)===path,invalid)
}
export function privateDirectory(path,create=false) {
  if (create && !exists(path)) mkdirSync(path,{mode:0o700})
  const s=lstatSync(path,{bigint:true})
  check(s.isDirectory() && realpathSync(path)===path && !(s.mode&0o077n) &&
    s.uid===BigInt(process.getuid()),invalid)
  return [s.dev,s.ino,s.birthtimeNs].join('/')
}

// The logical namespace is only an input to the existing ownership digest.
// No stored value is ever used as an executable, database or filesystem path.
export function registerInstallation(namespace=DESK) {
  const data=privateDirectory(LOCAL)
  const database=privateDirectory(DESK)
  const registration={schema:2,app:basename(ROOT),namespace,data,database}
  writeFileSync(marker,JSON.stringify(registration)+'\n',{flag:'wx',mode:0o600,flush:true})
  return readInstallation()
}
export function readInstallation() {
  const data=privateDirectory(LOCAL)
  const database=privateDirectory(DESK)
  const s=lstatSync(marker)
  check(s.isFile() && s.nlink===1 && s.uid===process.getuid() && !(s.mode&0o077) &&
    s.size<=8192 && realpathSync(marker)===marker,invalid)
  const m=JSON.parse(readFileSync(marker,'utf8'))
  check(m.schema===2 && m.app===basename(ROOT) && m.data===data && m.database===database &&
    typeof m.namespace==='string' && isAbsolute(m.namespace) && normalize(m.namespace)===m.namespace &&
    (m.namespace.endsWith('/UniAI-Data/database') || m.namespace.endsWith('/.local/desk')),invalid)
  return m
}
export function prepareInstallation() {
  check(!exists(transition),'工作台目录正在切换，请稍后再启动。')
  check(!exists(join(ROOT,'.local')) && !exists(join(ROOT,'UniAI 档案')),
    '存在旧工作台资料。请先停止旧工作台并执行 npm run migrate:layout，避免误建空工作台。')
  if (exists(RUNTIME)) programDirectory(RUNTIME)
  privateDirectory(LOCAL,true)
  if (exists(marker)) readInstallation()
  else {
    check(readdirSync(LOCAL).every(name=>name==='.DS_Store'),invalid)
    privateDirectory(DESK,true)
    registerInstallation()
  }
  for (const part of ['accounts','sessions','projects','practice','history'])
    privateDirectory(join(LOCAL,part),true)
}
