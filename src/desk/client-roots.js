import {DESK,sha,check} from '../common.js'
import {createNativeRoot,resumeNativeRoot,bindNativeRoot,ownsNativeSession} from '../providers/native-isolation.js'

// A profile belongs to a single native segment. Test adapters never receive
// a path in the production tree, even when using a real protocol name.
export function clientScope(store,t,role,client) {
  return {zone:store.root===DESK?'live':'test',root:store.root,
    project:t.id,role,client}
}
function actor(t) {return sha(JSON.stringify([t.id,t.folder??null,t.manager,t.epoch]))}
export function ownsBinding(store,t,role,client,record) {
  if (client==='local') return !!record?.id && !record.invalid
  if (store.subscriptions && (!record?.nativeAccount ||
    record.nativeAccount!==store.subscriptions.generation(client))) return false
  return !!record?.nativeProof && record.nativeActor===actor(t) &&
    ownsNativeSession(clientScope(store,t,role,client),record)
}
const unavailable=()=>Object.assign(new Error('无法核实客户端、角色或独立数据目录，未发送。'),{
  notDispatched:true,isolationBlocked:true,clientStatus:'unavailable'
})

// Every adapter call, including summaries and fallback reports, comes here.
// No stored record supplies a directory or a launch command. Profile
// ownership alone does not permit subscription use.
const identity=record=>record?JSON.stringify([record.id,record.nativeProof,record.nativeActor,record.nativeAccount,!!record.invalid]):null

export async function connectActor(broker,t,role,client,previous,signal,expected=previous) {
  signal.throwIfAborted()
  if (client==='local') {
    const session=await broker.open(client,undefined,previous,t,signal)
    return {session,binding:{},verify(){}}
  }
  const store=broker.store
  const scope=clientScope(store,t,role,client)
  if (!broker.enabled(client) || scope.zone==='live' && broker.injected ||
      previous && !ownsBinding(store,t,role,client,previous)) throw unavailable()
  const account=store.subscriptions?.generation(client)
  if (store.subscriptions && !account) throw unavailable()
  const owner=actor(t)
  let committed=identity(expected)
  // A new segment may legitimately replace an old registration. Keep its
  // exact prior identity pinned until the first validated reply is accepted.
  const verifyOwner=()=>{
    const live=store.thread(t.id)
    if (account!==store.subscriptions?.generation(client) || !broker.enabled(client) || !live || actor(live)!==owner ||
        identity(store.session(t.id,role,client))!==committed) throw unavailable()
  }
  verifyOwner()
  const profile=previous?resumeNativeRoot(scope,previous):createNativeRoot(scope)
  const session=await broker.open(client,profile.root,previous,t,signal,profile)
  try {
    signal.throwIfAborted()
    verifyOwner()
    check(session?.id && (!previous || previous.id===session.id),'客户端返回的会话编号不符，本条消息未发送')
    const binding={nativeProof:bindNativeRoot(profile,session.id),nativeActor:actor(t),
      ...(session.temporary?{ephemeral:true}:{}),...(account?{nativeAccount:account}:{})}
    const record={id:session.id,...binding}
    const verify=()=>{
      verifyOwner()
      session.assertOwner?.()
      if (record.id!==session.id || !ownsBinding(store,t,role,client,record))
        throw unavailable()
    }
    verify()
    return {session,binding,verify,committed(){
      committed=identity(record)
      verify()
    }}
  } catch (error) {
    session?.close()
    error.notDispatched=true
    throw error
  }
}
