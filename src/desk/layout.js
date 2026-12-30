import {lstatSync,mkdirSync,realpathSync} from 'node:fs'
import {dirname,join} from 'node:path'
import {check,DESK,LOCAL,sha} from '../common.js'
import {prepareInstallation} from '../installation.js'

const message='工作台目录必须属于 Next 或同一个独立的临时环境，不能指向个人客户端。'
function assertRoot(path,optional=false,privateMode=true) {
  const st=lstatSync(path,{throwIfNoEntry:false})
  if (!st && optional) return
  check(st?.isDirectory() && st.uid===process.getuid() && !(st.mode&(privateMode?0o077:0o022)) &&
    realpathSync(path)===path,message)
}
export function deskLayout(env) {
  const {UNIAI_DESK_ROOT:root,UNIAI_PRACTICE_ROOT:practice}=env
  if (root===undefined && practice===undefined)
    return {base:LOCAL,deskRoot:DESK,practiceRoot:join(LOCAL,'practice'),temporary:false}
  check(typeof root==='string' && typeof practice==='string',message)
  const base=dirname(root)
  check(/^(?:\/private\/tmp|\/tmp|\/private\/var\/folders\/[\w-]+\/[\w-]+\/T)\/uniai-[\w-]+$/.test(base)
    && root===join(base,'runtime') && practice===join(base,'practice'),message)
  assertRoot(base)
  assertRoot(root,true)
  assertRoot(practice,true)
  return {base,deskRoot:root,practiceRoot:practice,temporary:true}
}

// Distinguish two installations served successively on the same loopback
// port. This is a storage namespace, not an authorization credential.
export function deskIdentity({deskRoot}) {
  assertRoot(deskRoot)
  const {dev,ino,birthtimeNs}=lstatSync(deskRoot,{bigint:true})
  return sha(['desk-v1',dev,ino,birthtimeNs].join('/')).slice(0,32)
}

// Validate before opening the socket, service log or database. A symlinked
// parent must never cause even a temporary file to appear in another root.
export function prepareDesk(layout) {
  const {base,temporary,deskRoot,practiceRoot}=layout
  if (!temporary) prepareInstallation()
  assertRoot(base)
  mkdirSync(deskRoot,{mode:0o700,recursive:true})
  assertRoot(deskRoot)
  assertRoot(practiceRoot,true)
  for (const name of ['service.sock','service.log','desk.sqlite','desk.sqlite-wal','desk.sqlite-shm','desk.sqlite-journal']) {
    const st=lstatSync(join(deskRoot,name),{throwIfNoEntry:false})
    if (st) check((name==='service.sock'?st.isSocket():st.isFile()) && st.uid===process.getuid() && st.nlink===1,message)
  }
}
