// Interactive acceptance only. Never invoked by npm test or by the Web
// server. Requires a fresh, separate login on each run. It intentionally has
// no path, credential, provider override or user prompt option.
import {randomUUID} from 'node:crypto'
import {execFileSync} from 'node:child_process'
import {join,sep} from 'node:path'
import {lstatSync,mkdirSync,mkdtempSync,readdirSync,realpathSync,rmSync,writeFileSync} from 'node:fs'
import {once} from 'node:events'
import {Runtime} from '../../src/desk/runtime.js'
import {clientScope,ownsBinding} from '../../src/desk/client-roots.js'
import {resumeNativeRoot,nativeInvocation} from '../../src/providers/native-isolation.js'
import {managedCodex} from '../../src/managed-codex.js'
import {check,HISTORY} from '../../src/common.js'
import {structured} from '../../src/desk/plan.js'

const [client,approval,limit]=process.argv.slice(2)
check(['codex','gemini'].includes(client) && /^approval-[a-f0-9]{12}$/.test(approval) &&
  ['1','2','3'].includes(limit) && process.argv.length===5,'需要独立测试授权编号和回合上限。')
process.umask(0o077)
const receipts=join(HISTORY,'subscription-receipts')
mkdirSync(receipts,{recursive:true,mode:0o700})
check(realpathSync(receipts)===receipts && !(lstatSync(receipts).mode&0o077),'测试回执目录不可用')
const root=mkdtempSync('/private/tmp/uniai-auth-trial-')
const options={root:join(root,'runtime'),practice:join(root,'practice'),archive:false,subscriptions:'test'}
const mark='青桔-'+randomUUID().replaceAll('-','').slice(-6)
const inputs=[
  '这是一次临时口头练习。请只原样回答这个代号，不调用工具、不派单、不写入项目记忆。代号为「'+mark+'」。',
  '继续口头练习。上一条代号是什么？只回答代号，不要查资料，不做其他工作。',
  '最后一次口头练习。请只写出最初那个代号，不加解释、不查资料。'
]
let rt,count=0,thread,session,auth,expected,permitted=false,phase='启动'
const id=()=>randomUUID()
function start(){
  rt=new Runtime(options)
  const hub=rt.subscriptions,open=hub.open.bind(hub)
  hub.open=async (selected,profile,previous,signal)=>{
    check(selected===client && profile.zone==='test' && profile.root.startsWith(options.root+sep) &&
      (!previous || previous.id===session) && permitted,'范围异常')
    const peer=await open(selected,profile,previous,signal)
    const ask=peer.ask.bind(peer)
    peer.steer=()=>{throw new Error('禁止补话')}
    peer.ask=async (input,config)=>{
      check(permitted && count<Number(limit) && config.step==='manager' && config.data.request===expected &&
        input.includes(expected) && (!session || session===peer.id) && hub.generation(client)===auth,'禁止额外调用')
      // Confirm process ownership before each and every paid prompt, without
      // opening a user's history or enumerating other account data.
      nativeInvocation(profile)
      const child=peer.child
      check(child.pid && child.exitCode===null && !child.signalCode,'客户端已断开')
      const own=execFileSync('/usr/sbin/lsof',['-nP','-a','-p',String(child.pid),'-d','cwd,txt','-Fn'],
        {encoding:'utf8',timeout:5000}).split('\n')
      check(own.includes('n'+profile.cwd) &&
        (client==='codex'?own.includes('n'+managedCodex()):own.some(x=>x.endsWith('/.local/bin/agy'))),'进程或数据目录异常')
      permitted=false
      const item=join(receipts,approval+'-'+client+'-'+(count+1))
      writeFileSync(item,JSON.stringify({client,number:count+1,time:Date.now()}),{flag:'wx',mode:0o600,flush:true})
      count++
      console.log(client,'提交合成提示',count)
      return await ask(input,config)
    }
    return peer
  }
}
async function run(){
  phase='独立登录'
  start()
  rt.store.subscribe(()=>{
    const c=rt.catalog().find(item=>item.id===client)
    if (c?.phase==='waiting' || c?.phase==='failed') console.log(client,c.phase,c.detail)
  })
  await rt.subscriptions.start(client)
  auth=rt.subscriptions.generation(client)
  check(auth && rt.catalog().find(c=>c.id===client)?.available,'登录未通过')
  const command=body=>rt.command({...body,key:id()})
  ;({thread}=command({op:'practice',client}))
  command({op:'permission',thread,permission:'read',collaborators:[]})
  for(let i=0;i<Number(limit);i++){
    if (i===2) {
      phase='重启'
      await rt.close()
      start()
      await rt.subscriptions.ready()
      check(rt.subscriptions.generation(client)===auth,'登录未独立恢复')
    }
    phase='第 '+(i+1)+' 次管家对话'
    permitted=true
    expected=inputs[i]
    const {batch}=command({op:'send',thread,client,text:expected})
    const b=await rt.wait(batch)
    if (b.state!=='done') {
      console.log('结果',b.state,!!b.notDispatched,b.diagnostic?.status??'无',String(b.error??'').replace(/https?:\S+|[\w-]{16,}|\/\S+|[^ ]*@\S+/g,'[隐藏]').slice(0,90))
      throw new Error('管家未完成')
    }
    const t=rt.store.thread(thread)
    const record=rt.store.verifiedSession(t,'manager',client)
    check(!permitted && b.tasks.length===0 && !b.verified && !b.proposal && readdirSync(t.path).length===0 &&
      ownsBinding(rt.store,t,'manager',client,record) && record.nativeAccount===auth &&
      (!session || session===record.id),'会话或权限异常')
    const registered=resumeNativeRoot(clientScope(rt.store,t,'manager',client),record)
    check(registered.root.startsWith(options.root+sep),'原生目录异常')
    session=record.id
    const reply=rt.store.entry(b.answer)
    const ok=(structured(reply.output)?.answer??reply.output).trim().includes(mark)
    const evidence={client,number:count,verified:ok,tokens:reply.meta.tokens,ms:reply.meta.ms,
      resumed:i>0,restarted:i===2,sessionBound:true,projectFiles:0}
    console.log('验收',evidence)
    writeFileSync(join(receipts,approval+'-'+client+'-'+count+'-result'),JSON.stringify(evidence),
      {flag:'wx',mode:0o600,flush:true})
    check(ok,'回执不符')
  }
}
try {await run()}
catch {console.error('停止于',phase,'，未重发。');process.exitCode=1}
finally {
  permitted=false
  if(rt) await rt.close()
  if (realpathSync(root)===root && /^\/private\/tmp\/uniai-auth-trial-\w+$/.test(root)) rmSync(root,{recursive:true,force:true})
  console.log('本次提示数',client,count,'临时测试目录已关闭。')
}
