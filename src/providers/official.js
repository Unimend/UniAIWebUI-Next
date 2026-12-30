import {binary,installation,tools} from '../native-paths.js'
export {binary}
export {clientDiagnostic,validateSelection} from './options.js'
export {nativeInvocation,sandboxProfile} from './native-isolation.js'

const local='本机规则 · 不消耗订阅'
export function clients() {
  return [...Object.entries(tools).map(([id,{title:name,detail}])=>({
    id,name,detail,available:false,live:true
  })),{id:'local',name:'离线演练',detail:local,available:true,live:false}]
}

export async function clientOptions(client,_root,signal) {
  signal?.throwIfAborted()
  return client==='local' ? {status:'available',detail:local,models:[]} :
    {status:'unavailable',detail:installation(client).detail,models:[]}
}

// Keep this barrier independent of the UI, catalog, environment and any
// persisted binding. A valid directory alone never authorizes a subscription.
export function launch(client) {
  throw Object.assign(new Error(installation(client).detail),{
    notDispatched:true,isolationBlocked:true,clientStatus:'unavailable'
  })
}

export async function openOfficial(client,_root,_previous,_project,signal) {
  signal?.throwIfAborted()
  return launch(client)
}
