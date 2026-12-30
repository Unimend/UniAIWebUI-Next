import {fork} from 'node:child_process'
import {randomBytes} from 'node:crypto'
import {createInterface} from 'node:readline'
import {check,windows,ROOT} from '../common.js'
import {prepareDesk,deskIdentity} from '../desk/layout.js'
import {layout,deskRoot,practiceRoot} from '../desk/transport.js'
import {Runtime} from '../desk/runtime.js'
import {handle} from '../desk/views.js'

const lines=createInterface({input:process.stdin,terminal:false})
const token=randomBytes(32).toString('hex'),port=4397
let rt,workspace,web,closing=false,disconnected=false,ready=false,serving=0
const write=s=>{if(!disconnected)process.stdout.write(s+'\n')}
const busy=()=>rt?.running.size || rt?.stages.running.size || rt?.projectJobs.active.size || rt?.subscriptions?.pending
function failure(msg){
  write('ERROR '+msg)
  lost()
}
async function shutdown(){
  if(closing)return
  if(serving && !busy()){
    setTimeout(shutdown,80)
    return
  }
  if(busy()){
    if(disconnected)setTimeout(shutdown,1000)
    else write('BUSY')
    return
  }
  closing=true
  if(web?.connected)web.disconnect()
  try{await rt?.close()}finally{process.exit(0)}
}
function lost(){
  if(disconnected)return
  disconnected=true
  shutdown()
}
process.stdout.on('error',lost)
lines.on('line',s=>{if(s==='quit')shutdown()})
lines.on('close',lost)
function front(tries=0){
  if(closing || disconnected)return
  const child=web=fork(new URL('./front.js',import.meta.url),[],{
    cwd:ROOT,windowsHide:true,stdio:['ignore','ignore','inherit','ipc'],serialization:'advanced'
  })
  const tell=m=>{if(child.connected)child.send(m,err=>{if(err && child.connected)child.disconnect()})}
  const watchdog=setTimeout(()=>child.kill(),15000)
  child.on('message',async m=>{
    if(closing || web!==child)return
    if(m.op==='failed')return failure(m.reason)
    if(m.op==='ready'){
      clearTimeout(watchdog)
      const actualPort=Number.isInteger(m.port)?m.port:port
      if(!ready)write(actualPort===4397?'READY '+token:'READY '+token+' '+actualPort)
      ready=true
      return
    }
    if(m.op!=='call')return
    serving++
    try{tell({op:'result',id:m.id,value:await handle(rt,m.payload)})}
    catch(e){tell({op:'result',id:m.id,error:String(e?.message||'处理失败').slice(0,500)})}
    finally{serving--}
  })
  child.once('error',()=>failure('无法运行窗口服务'))
  tell({op:'start',token,port,workspace})
  const unsubscribe=rt.store.subscribe(cursor=>tell({op:'cursor',cursor}))
  child.once('exit',()=>{
    clearTimeout(watchdog)
    unsubscribe()
    web=null
    if(!closing && !disconnected){
      if(tries<3)setTimeout(()=>front(tries+1),350)
      else failure('窗口服务反复退出，请稍后重启')
    }
  })
}
try{
  check(windows && process.arch==='x64' && !layout.temporary && process.env.UNIAI_DESKTOP==='1','请双击 UniAI.exe')
  prepareDesk(layout)
  workspace=deskIdentity(layout)
  rt=new Runtime({root:deskRoot,practice:practiceRoot,archive:true,subscriptions:true})
  front()
}catch(e){failure(String(e.message).replace(/[\r\n]/g,' ').slice(0,300))}
