import {$,button,esc} from './ui.js'

const inProgress=new Set(['starting','waiting','verifying'])
const list=items=>items.filter(item=>item.phase)
const mode=new Map([['disabled','超额按量计费已关闭'],['limited','已开启超额计费，设有上限'],
  ['unlimited','已开启超额计费，未设上限'],['noPersonalLimit','已开启超额计费，未设个人上限']])
const period=new Map([['hourly','本小时'],['daily','今日'],['weekly','本周'],['monthly','本月'],['yearly','本年']])
export function usageLabel(data) {
  if(data?.loading)return '正在查询 Grok 套餐…'
  if(data?.managed)return '套餐由团队管理，请在官方页面查看。'
  const valid=Number.isFinite(data?.remaining) && data.remaining>=0 && data.remaining<=100
  const info=[valid?(period.get(data.period)??'本周期')+'剩余 '+data.remaining+'%':'套餐余量暂不可用']
  if(valid && Number.isFinite(data.resetsAt))info.push(new Date(data.resetsAt).toLocaleString('zh-CN',
    {month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'})+' 重置')
  info.push(mode.get(data?.metered)??'超额计费状态未知')
  if(Number.isFinite(data?.checkedAt))info.push(new Date(data.checkedAt).toLocaleTimeString('zh-CN',
    {hour:'2-digit',minute:'2-digit'})+' 查询')
  return info.join(' · ')
}
const row=(c,usage)=>{
  const attr='data-id="'+esc(c.id)+'" data-revision="'+esc(c.revision)+'"'
  const act=(name,text,style='',symbol='')=>button('subscription-'+name,text,symbol,attr,style)
  const status=c.phase==='signedOut'?(c.needsDownload?'首次使用将从官方获取并校验客户端':c.id==='grok'?'由 Grok Build 官方程序在 cursor.com 授权':'在官方页面登录已有订阅'):c.detail
  const primary=act('login',c.needsDownload?'获取并登录':{codex:'用 ChatGPT 登录',gemini:'用 Google 登录',grok:'用 Grok 登录'}[c.id],'primary','external')
  const quota=!c.windows && c.id==='grok' && c.available
  const query=quota?button('subscription-usage','查余量','',attr+(usage?.loading?' disabled':'')):''
  const reuse=c.canReuse?act('reuse',c.temporary?'重新核对':'复用现有登录'):''
  const controls=c.available ? query+act('pause',c.temporary?'停用复用':'停用')+act('choose','使用','primary','check'):
    inProgress.has(c.phase)?act('cancel','取消登录'):
    c.temporary?act('pause','停用复用')+reuse:
    reuse+(c.canResume?act('login','重新登录')+act('resume','恢复独立登录','primary'):primary)
  return '<div class="account-row '+esc(c.phase)+'"><div><b>'+esc(c.name)+
    '</b><small>'+esc(status)+'</small></div><div class="account-controls">'+controls+'</div>'+
    (c.canReuse?'<div class="tiny account-usage">'+(c.temporary?
      '临时线程结束后，下一轮从 Next 原文交接。停用复用不会退出本机账号。':
      '复用时由官方 Codex 核对这台 Mac 的登录。只开临时线程，记录保留在 Next。')+'</div>':'')+
    (quota && usage?'<div class="tiny account-usage">'+esc(usageLabel(usage))+'</div>':'')+'</div>'
}
export function createSubscriptions({api,showModal,refresh,choose,clients,blocked}) {
  let rendered='',usage
  const content=items=>(items.some(c=>c.windows)?'<p>每个客户端独立登录。点击「获取并登录」后才会下载相应程序，可能需要数百 MB。</p>':'<p>默认使用独立登录。Codex 也可以复用本机 ChatGPT 登录，不导入日常聊天。</p>')+
    '<div class="account-list" aria-live="polite">'+list(items).map(c=>row(c,
      c.id==='grok'&&usage?.revision===c.revision?usage:undefined)).join('')+'</div>'+
    '<p class="tiny">授权在系统浏览器完成。不要把验证码或令牌发进对话。登录不会发送任务，使用真实管家会消耗对应订阅。停用后保留本机数据。</p>'
  function sync(){
    const items=list(clients())
    const entry=$('accounts')
    if (!entry) return
    entry.hidden=!items.length
    entry.querySelector('small').textContent=items.some(c=>inProgress.has(c.phase))?'登录中':
      items.some(c=>c.available)?items.filter(c=>c.available).length+' 已连接':''
    if (!$('modal').open || $('modal').dataset.kind!=='subscriptions') return
    const next=content(items)
    if (rendered!==next) {
      $('dialog-content').innerHTML=next
      $('dialog-error').textContent=''
      rendered=next
    }
  }
  async function act(el){
    const {op,id,revision}=el.dataset
    if (op==='subscriptions') {
      if (!usage?.loading)usage=undefined
      showModal('subscriptions','订阅登录',rendered=content(clients()))
      return
    }
    const action=op.slice('subscription-'.length)
    const c=clients().find(item=>item.id===id)
    if (!c || c.revision!==revision) { await refresh(true); return }
    if(action==='usage'){
      if(id!=='grok' || !c.available || usage?.revision===revision && usage.loading)return
      const pending=usage={revision,loading:true}
      sync()
      let result
      try{result=await api('subscription',{client:id,action,revision})}
      finally{
        if(usage===pending){
          usage={...result,revision}
          sync()
        }
      }
      return
    }
    if (action==='choose') {
      if (blocked() || !c.available) throw new Error('请等当前任务结束，再切换客户端。')
      $('modal').close()
      choose(id)
      return
    }
    await api('subscription',{client:id,action,revision})
    await refresh(true)
  }
  return {act,sync}
}
