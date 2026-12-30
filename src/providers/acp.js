import { check } from '../common.js'
import { Peer, usageOf, promptError } from './peer.js'
import { acpCatalog, confirmChoice, grokModel, hasChoice, picker, validateSelection } from './options.js'
import { grokEvent, grokUsage } from './grok-protocol.js'

export class AcpSession extends Peer {
  async initialize(client) {
    this.client = client
    const hello = await this.rpc('initialize', {
      protocolVersion:1, clientCapabilities:{}, clientInfo:{ name:'uniai-next', version:'0.2.0' }
    })
    check(hello.protocolVersion === 1, '需要 ACP v1')
    this.acceptsImages=hello.agentCapabilities?.promptCapabilities?.image===true
    if(client==='grok')this.grokModels=hello._meta?.modelState
    return hello.agentCapabilities ?? {}
  }
  async probe(client,cwd) {
    const caps = await this.initialize(client)
    let status = 'unknown'
    if (caps.auth?.status) {
      const {state} = await this.rpc('auth/status',{})
      if (state==='unauthenticated') return picker(null,null,null,'login-required')
      if (state==='authenticated' || state==='not_required') status = 'available'
    }
    if (client==='grok' && !caps.sessionCapabilities?.options) {
      let catalog=acpCatalog(client,{models:this.grokModels})
      if(!catalog.models.length){
        const state=await this.rpc('_x.ai/models/list',{},15000)
        catalog=acpCatalog(client,{models:state.result??state})
      }
      const preferred=catalog.models.find(m=>m.id===catalog.current)??catalog.models[0]
      return picker(catalog,preferred?.id,preferred?.defaultEffort,preferred?'available':status)
    }
    if (!caps.sessionCapabilities?.options) return picker(null,null,null,status)
    const catalog = acpCatalog(client,await this.rpc('session/options',{cwd}))
    return picker(catalog,catalog.current,catalog.effort,status)
  }
  async options() {
    return picker(this.catalog,this.modelId,this.effort)
  }
  updateCatalog(session) {
    if(this.client==='grok'){
      if(session.models?.availableModels)this.grokModels=session.models
      if(this.grokModels)session={...session,models:{...this.grokModels,...session.models}}
    }
    this.catalog = acpCatalog(this.client,session)
    const current = this.catalog.models.find(m=>m.id===this.catalog.current)
    if (current) {
      this.modelId = current.id
      this.model = current.name
    }
    this.effort = this.catalog.effort
  }
  async configure(key,value,signal) {
    const configId = key==='model' ? this.catalog.modelConfig : this.catalog.effortConfig
    const sessionId = this.id
    if (key==='model' && !configId) {
      // Legacy ACP model selection is only offered for models explicitly
      // listed by that same session. Its success response can be empty.
      const result = await this.rpc('session/set_model',{sessionId,modelId:value},15000,signal)
      confirmChoice(result && typeof result==='object' && !Array.isArray(result) &&
        (result.sessionId==null || result.sessionId===sessionId) &&
        (result.models?.currentModelId==null || result.models.currentModelId===value),'无法确认所选模型')
      this.catalog.current = this.modelId = value
      this.model = this.catalog.models.find(m=>m.id===value).name
      this.effort = undefined
      for (const model of this.catalog.models) model.efforts = []
      return
    }
    const set=v=>this.rpc('session/set_config_option',{sessionId,configId,value:v},15000,signal)
    let response
    try{response=await set(value)}
    catch(error){
      if(this.client!=='grok'||error.code!==-32602)throw error
      response=await set({value})
    }
    confirmChoice((response?.sessionId==null || response.sessionId===sessionId) &&
      response?.configOptions?.find(o=>o.id===configId)?.currentValue===value,'无法确认所选模型或思考档位')
    const expectedModel = key==='model' ? value : this.modelId
    this.updateCatalog(response)
    confirmChoice(this.catalog.current===expectedModel && this.modelId===expectedModel &&
      (key!=='effort' || this.effort===value),'官方客户端未确认当前模型和思考档位')
  }
  async open(client, cwd, previous) {
    check(!this.id && (!previous || (typeof previous.id === 'string' && previous.id.length)),
      '需要已登记的 ACP 会话编号')
    const caps = await this.initialize(client)
    const params = { cwd, mcpServers:[] }
    if(client==='grok')params._meta={autoMode:false,yoloMode:false}
    let session
    if (previous) {
      check(caps?.sessionCapabilities?.resume || caps?.loadSession, '官方客户端未提供续聊能力，已保留原会话')
      const method = caps.sessionCapabilities?.resume ? 'session/resume' : 'session/load'
      const attach=m=>this.rpc(m,{ ...params,sessionId:previous.id },client==='grok'?70000:undefined)
      try{session=await attach(method)??{}}
      catch(error){
        if(client!=='grok' || method!=='session/resume' || !caps.loadSession ||
          ![-32601,-32602].includes(error.code))throw error
        session=await attach('session/load')??{}
      }
      check(session.sessionId == null || session.sessionId === previous.id, 'ACP 恢复的会话编号不一致')
      this.id = previous.id
    } else {
      session = await this.rpc('session/new', params,client==='grok'?70000:undefined)
      this.id = session.sessionId
    }
    check(this.id, '官方客户端没有返回会话编号')
    this.updateCatalog(session)
    const {current,models:choices,offered} = this.catalog
    // An acknowledged resume/load may omit the optional model catalogue.
    // Reuse an already confirmed selection only for that very same session.
    const retained = !offered && previous?.id === this.id && previous.modelId && (!current || previous.modelId === current) &&
      (client==='gemini' ? /gemini/i.test(previous.model) || /gemini/i.test(previous.modelId) : grokModel(previous.modelId))
    const selected = previous?.modelId ? choices.find(m=>m.id===previous.modelId) :
      choices.find(m=>m.id===current) ?? choices.find(m=>/flash/i.test(m.name)) ?? choices[0]
    if (selected && current!==selected.id) await this.configure('model',selected.id)
    if (!selected) {
      const reported = !offered && !previous?.modelId && this.catalog.reported
      check(retained || reported || (client==='grok' && !offered && !previous?.modelId && !current),
        '无法确认订阅模型，请检查官方客户端登录和网络')
      this.modelId = retained ? previous.modelId : reported ? current : undefined
      this.model = (retained && previous.model) || this.modelId || 'Grok · 默认'
    }
    if (session.modes?.currentModeId && session.modes.currentModeId !== 'default') {
      check(session.modes.availableModes?.some(o => o.id === 'default'), '需要关闭官方客户端自动执行模式')
      await this.rpc('session/set_mode', { sessionId:this.id, modeId:'default' })
    }
    return this
  }
  onDenied(_method, params) {
    if (this.turn && (!params?.sessionId || params.sessionId === this.id)) {
      this.turn.observed = true
      this.turn.tool = true
    }
  }
  notify(method, params) {
    const turn = this.turn
    if (!this.id || params?.sessionId !== this.id || params._meta?.isReplay) return
    const standard=method==='session/update'
    if(!standard && this.client!=='grok')return
    const u = params.update
    if (u?.sessionUpdate==='config_option_update' && Array.isArray(u.configOptions)) this.updateCatalog(u)
    if (!turn?.submitted || turn.signal.aborted) return
    if(this.client==='grok' && !grokEvent(turn,method,params))return
    turn.observed = true
    if (standard && u?.sessionUpdate === 'agent_message_chunk' && u.content?.type === 'text' && typeof u.content.text === 'string') {
      turn.text += u.content.text
      turn.onText(turn.text)
    } else if (u?.sessionUpdate === 'tool_call' || u?.sessionUpdate === 'tool_call_update') turn.tool = true
  }
  payload(text,attachments=[]) { return { sessionId:this.id, prompt:[{type:'text',text},...attachments] } }
  async ask(text, { onText, signal, model, effort, attachments=[] }) {
    signal.throwIfAborted()
    check(this.id && !this.turn, '会话未建立或正在执行')
    if(!this.acceptsImages && attachments.some(a=>a.type==='image'))
      throw Object.assign(new Error('当前客户端未声明支持图片。本次消息未发出，可放回草稿后更换客户端或移除图片。'),{notDispatched:true})
    const turn = this.turn = { text:'', onText, signal, steers:[] }
    const cancel = () => {
      if (!turn.submitted) return
      if (!this.error) this.send({ method:'session/cancel', params:{ sessionId:this.id } })
      turn.force = setTimeout(() => this.close(), 5000)
    }
    signal.addEventListener('abort', cancel, { once:true })
    try {
      if (hasChoice(model)) {
        validateSelection(await this.options(),{model})
        if (model!==this.modelId) await this.configure('model',model,signal)
      }
      if (hasChoice(effort)) {
        validateSelection(await this.options(),{effort})
        if (effort!==this.effort) await this.configure('effort',effort,signal)
      }
      signal.throwIfAborted()
      confirmChoice((!this.catalog?.current || this.catalog.current===this.modelId) &&
        (!hasChoice(model) || model===this.modelId) && (!hasChoice(effort) || effort===this.effort),
        '官方客户端的模型或档位已变化，请重新确认')
      if(this.client==='grok'){
        confirmChoice(grokModel(this.modelId),'请先确认 Grok 订阅模型，无法使用自动路由。')
        turn.window=this.catalog.models.find(m=>m.id===this.modelId)?.contextWindow
      }
      turn.submitted = true
      const r = await this.rpc('session/prompt', this.payload(text,attachments), 300000)
      turn.finishing = true
      // Steering uses the same stream. Keep its tail until every previously
      // accepted steer returns, even if the initial prompt completed first.
      await Promise.all(turn.steers)
      signal.throwIfAborted()
      const usage=this.client==='grok'?grokUsage(turn,r):usageOf(r.usage)
      check(!turn.tool && r.stopReason === 'end_turn', '客户端尝试调用外部工具或没有正常完成，已停止')
      return { text:turn.text, ...usage }
    } catch (error) {
      signal.throwIfAborted()
      throw promptError(error,turn)
    } finally {
      clearTimeout(turn.force)
      signal.removeEventListener('abort', cancel)
      this.turn = null
    }
  }
  // Antigravity documents steering via session/prompt. Other ACP servers
  // receive a normal queued message only once their active prompt is over.
  canSteer() {
    return this.client === 'gemini' && Boolean(this.turn?.submitted && !this.turn.finishing && !this.turn.signal.aborted && !this.error)
  }
  async steer(text) {
    check(this.canSteer(), '当前会话不能即时补话')
    const ack = this.rpc('session/prompt', this.payload(text), 300000, this.turn.signal).then(response => {
      check(response && typeof response === 'object' && !Array.isArray(response) &&
        (!response.stopReason || response.stopReason === 'end_turn'), '客户端未确认补话')
    })
    this.turn.steers.push(ack)
    return ack
  }
}
