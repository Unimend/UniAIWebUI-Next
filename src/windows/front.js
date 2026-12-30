import {deskWeb} from '../desk/http.js'
import {receipt,RuntimeRefusal} from '../desk/transport.js'
import {check} from '../common.js'

// Only the Runtime holds the database. Anonymous, inherited IPC carries
// requests and cursor numbers. No named pipe or secondary HTTP port.
check(process.send && process.platform==='win32','请双击 UniAI.exe')
let server,seq=0,last
const streams=new Set(),pending=new Map()
function send(payload){
  return new Promise((resolve,reject)=>{
    check(pending.size<128,'请稍后重试')
    const id=++seq
    const fail=()=>{pending.delete(id);reject(new Error('未收到工作台确认'))}
    const timer=setTimeout(fail,190000)
    pending.set(id,response=>{
      clearTimeout(timer)
      if(response.error)return reject(new RuntimeRefusal(response.error))
      const value=response.value
      if(value===undefined || payload?.op==='command' && !receipt(value,payload.body) ||
        payload?.op==='lookup' && !(value?.accepted===false || value?.accepted===true && receipt(value.result)))return fail()
      resolve(value)
    })
    process.send({op:'call',id,payload},error=>{if(error){clearTimeout(timer);fail()}})
  })
}
function notifications(notify){
  streams.add(notify)
  if(last!==undefined)notify(last)
  return ()=>streams.delete(notify)
}
process.on('disconnect',()=>process.exit(0))
process.on('message',m=>{
  if(m.op==='start' && !server){
    const {token,workspace,port}=m
    check(/^[0-9a-f]{64}$/.test(token),'窗口标识无效')
    let activePort=port,retried=false
    server=deskWeb({port,workspace,send,notifications,ensureRuntime:async()=>{},
      authorize:req=>req.headers.host==='127.0.0.1:'+activePort && req.headers['x-uniai-window']===token})
    server.on('error',e=>{
      if(e.code==='EADDRINUSE' && !retried){
        retried=true
        server.listen({host:'127.0.0.1',port:0,exclusive:true})
        return
      }
      process.send({op:'failed',reason:e.code==='EADDRINUSE'?'端口已占用':'无法启动本地窗口服务'})
    })
    server.once('listening',()=>{
      const addr=server.address()
      activePort=addr && typeof addr==='object'?addr.port:port
      process.send({op:'ready',port:activePort})
    })
    server.listen({host:'127.0.0.1',port,exclusive:true})
  }else if(m.op==='cursor'){
    last=m.cursor
    for(const notify of streams)notify(last)
  }else if(m.op==='result'){
    const done=pending.get(m.id)
    pending.delete(m.id)
    done?.(m)
  }
})
