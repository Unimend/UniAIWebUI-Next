// A completed progress item can be shown and searched, but is never a
// candidate answer. Keep raw text only in its own original, referenced by ID.
export function activityLog(store,b,actor,call,meta,signal) {
  const seen = new Set()
  const publicText = new Set()
  let open = true
  function record(event) {
    if (!open || signal.aborted || meta.client !== 'codex' ||
      typeof event?.id !== 'string' || !event.id || seen.has(event.id)) return
    if (event.kind === 'compacted') {
      seen.add(event.id)
      meta.compactions=(meta.compactions ?? 0)+1
      store.lock(()=>{
        store.exec('UPDATE original SET meta=? WHERE id=?',JSON.stringify(meta),call)
        store.event(b.thread,b.id,'context-compacted',{actor,call,count:meta.compactions})
      })
      return
    }
    if (event.kind !== 'progress' || !['commentary','partial_answer'].includes(event.phase) ||
      typeof event.text !== 'string' || !event.text.trim()) return
    seen.add(event.id)
    publicText.add(event.text)
    store.lock(()=>{
      meta.lastProgress=store.add(b,actor,'progress','',{
        call,phase:event.phase,client:meta.client,stage:meta.stage,attempt:meta.attempt
      },event.text)
      // Replace the transient stream value when the public item becomes
      // durable. A later final answer always belongs to the parent turn.
      store.exec("UPDATE original SET meta=?,output=CASE WHEN output=? THEN '' ELSE output END WHERE id=?",
        JSON.stringify(meta),event.text,call)
    })
  }
  return {record,stop(){open=false},stream:text=>publicText.has(text)?'':text}
}
