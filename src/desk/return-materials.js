import {check} from '../common.js'
import {readText} from '../executor/files.js'
import {readResult} from './result-record.js'

// Apply a shared budget to extra material in one manager turn. An incomplete
// file is never presented as a usable source. The receipt stays addressable.
function fits(value,budget) {
  const bytes=Buffer.byteLength(JSON.stringify(value))
  if (bytes>16*1024 || bytes>budget.remaining) return false
  budget.remaining-=bytes
  return true
}

export function projectReceipt({store,thread,b,ws},job,budget) {
  const {summary='short',files=[]}=job.returns??{}
  const receipt={id:job.id,record:job.call}
  if (summary!=='none') receipt.summary=job.receipt
  if (summary!=='full' && !files.length) return receipt
  // Verify the issuing ticket, accepted attempt, current session and original
  // before projecting any additional text to a manager, even across clients.
  const report=readResult(store,thread,b,null,job.call,{length:summary==='full'?16384:1})
  if (summary==='full') {
    const full={summary:report.summary,...(report.details?{details:report.details}:{})}
    if (report.next===undefined && fits(full,budget)) Object.assign(receipt,full)
    else receipt.deferred='完整结论较长，可用 inspect.result 按 record 分页读取'
  }
  if (files.length) receipt.files=files.map(path=>{
    // ws.read falls back to other authors or the original project. A request
    // for a worker's output must never have that fallback.
    const f=job.outputs?.find(f=>f.name===path && f.actor===job.id)
    if (!f) return {path,unavailable:'该助手没有交付此文件'}
    const {hash,text}=readText(ws.outputDir(job.id,f.attempt),path)
    check(hash===f.hash,'回传文件与助手回执不一致')
    if (hash===null) return {path,deleted:true}
    const item={path,text}
    return fits(item,budget)?item:{path,bytes:f.bytes,deferred:'超出自动回传预算，可用 inspect.files 单独读取'}
  })
  return receipt
}
