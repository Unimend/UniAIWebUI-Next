// Local evidence only. No Runtime, native executable, credential contents,
// personal index, workspace file or new message is needed for this check.
import {lstatSync,readFileSync,realpathSync} from 'node:fs'
import {join} from 'node:path'
import {DESK,HISTORY,check,directory,sha} from './common.js'
import {Ledger} from './desk/ledger.js'
import {clientScope,ownsBinding} from './desk/client-roots.js'
import {resumeNativeRoot} from './providers/native-isolation.js'

const cases=[
  {client:'gemini',tag:'bb767c661203',blocked:0,
    thread:'beeaaa831e942a043db394ac882bcc95d5d15e54baafb84aa7658bdf1c490adc',
    original:'2e41cbbf24da5f05eb2ad8943432a4f1dadbf0b4bcf46677625b44e4163e87bd'},
  {client:'grok',tag:'da9c2963682f',blocked:2,
    thread:'62ea62e4f5d6a5fc458554c4923dfba9e4316d70e3072fb1b4f924726a1e422d',
    original:'637e7e04ce66e7a4fd1f6c59633024ff1c820fe93b36c8dc1af334fcdc358638'}
]
const root=DESK,receipts=join(HISTORY,'subscription-receipts')
function receipt(tag,suffix=''){
  const path=join(receipts,'approval-'+tag+'-4397'+suffix)
  const st=lstatSync(path)
  check(st.isFile()&&st.nlink===1&&realpathSync(path)===path&&st.size<8192&&
    st.uid===process.getuid()&&!(st.mode&0o077),'练习回执文件异常')
  return JSON.parse(readFileSync(path,'utf8'))
}
function index(path){
  const st=lstatSync(path)
  check(st.isFile()&&st.size>0&&st.nlink===1&&st.uid===process.getuid()&&
    realpathSync(path)===path,'Next 专用索引不可确认')
}
function verify(db,{client,tag,thread,original,blocked}){
  const proof=receipt(tag)
  check(sha(proof.thread)===thread && typeof proof.mark==='string'&&proof.mark.length>6,'练习标识不符')
  const t=db.thread(proof.thread)
  check(t.practice,'目标并非独立练习')
  const binding=db.session(t.id,'manager',client)
  check(ownsBinding(db,t,'manager',client,binding)&&sha(binding.nativeAccount)===proof.auth,'原生会话或授权登记不符')
  const account=db.one('SELECT id,proof AS nativeProof FROM native_accounts WHERE client=?',client)
  check(binding.nativeAccount===account?.id,'当前工作台已更换授权，不能重新确认原生目录')
  const login=resumeNativeRoot({root,client,zone:'live',project:'subscription',role:'account'},account)
  const actor=resumeNativeRoot(clientScope(db,t,'manager',client),binding)
  check(actor.root!==login.root,'账号和角色目录重复')
  if(client==='grok'){
    index(join(actor.config,'agent-host','data.sqlite'))
    check(!lstatSync(join(actor.config,'auth.json'),{throwIfNoEntry:false}),'角色目录存在额外登录文件')
  }else index(join(login.home,'.gemini','antigravity-cli','conversation_summaries.db'))
  // Restrict the lookup to the original synthetic exercise even when the
  // user later continues the practice. Never enumerate unrelated threads.
  const batches=db.rows('SELECT id FROM batches WHERE thread=? ORDER BY created,rowid LIMIT ?',
    t.id,blocked+3).map(({id})=>db.batch(id))
  const records=batches.map(b=>db.entries(b.id))
  check(sha(JSON.stringify(records))===original,'验收时的原文或元数据已改变')
  const rows=[],runtimes=[]
  for(const [i,b] of batches.entries()){
    check(b.thread===t.id&&b.client===client&&b.singleReply&&!b.deliveryIssue&&
      !b.reviewer&&!b.tasks.length&&!b.proposal&&!b.verified&&!db.publication(b.id),'存在非练习任务或工程交付')
    const [user,turn]=records[i]
    check(user?.id===b.user && user.kind==='user','缺少用户原文')
    if(i<blocked){
      const attempt=receipt(tag,i===0?'-1-result':'-try-2-result')
      check(b.state==='blocked' && b.notDispatched && !b.managerCall && !turn &&
        attempt.notSent && !attempt.calls,'无法确认建会话失败时未向模型发送')
      continue
    }
    const n=i-blocked+1
    const result=receipt(tag,client==='grok'?'-prompt-'+n:'-'+n+'-result')
    const m=turn?.meta
    check(records[i].length===2 && b.state==='done' && b.managerCall===turn?.id && turn?.kind==='turn' &&
      turn.actor==='manager'&&m.client===client&&m.done&&m.state==='done'&&m.stage==='manager'&&
      binding.id===b.session&&m.session===binding.id&&b.route.mode==='native','原生续聊与管家回执不符')
    check(turn.input.includes(proof.mark)===(n===1)&&user.input.includes(proof.mark)===(n===1)&&
      turn.output.includes(proof.mark),'合成代号被重新提示或回答错误')
    check(result.number===n&&result.owned&&result.verified&&result.calls===1&&result.written===0&&
      result.tokens===m.tokens&&result.ms===m.ms&&result.runtime&&
      (n===1||result.sameSession===true),'进程归属、用量或时间回执不符')
    runtimes.push(result.runtime)
    rows.push({n,model:m.modelId,ms:m.ms,tokens:m.tokens,markerInPrompt:n===1,matched:true})
  }
  check(rows.length===3&&runtimes[0]===runtimes[1]&&runtimes[1]!==runtimes[2],'缺少重启前后的三条实测')
  return {client,blockedBeforeDispatch:blocked,turns:rows,nativeSessions:1,restarted:true,
    assistants:0,writes:0,totalMs:rows.reduce((s,x)=>s+x.ms,0),tokens:rows.reduce((s,x)=>s+x.tokens,0)}
}
let db
try{
  directory(receipts)
  db=new Ledger(root,{readOnly:true})
  console.log(JSON.stringify({verified:true,results:cases.map(c=>verify(db,c))},null,2))
}catch(error){
  console.error('无法复核本机订阅练习。'+(/^[\u4e00-\u9fff]/.test(error.message)?error.message:'请检查 Next 的验收文件与原生登记。'))
  process.exitCode=1
}finally{db?.close()}
