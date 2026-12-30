import { Peer } from '../providers/peer.js'
import { check } from '../common.js'

export class Acp extends Peer {
  constructor(child) {
    super(child)
    this.turns = new Map()
  }

  notify(method, params) {
    if (method !== 'session/update') return
    const turn = this.turns.get(params.sessionId)
    if (!turn) return
    const u = params.update
    if (u.sessionUpdate === 'agent_message_chunk' && u.content.type === 'text') turn.text += u.content.text
    if (u.sessionUpdate === 'tool_call') turn.tools++
  }

  async init() {
    const hello = await this.rpc('initialize', { protocolVersion: 1, clientCapabilities: {},
      clientInfo: { name: 'uniai-next', version: '0.1.0' } })
    check(hello.protocolVersion === 1, '需要 ACP v1')
    return hello.agentInfo
  }

  async create(cwd) {
    const s = await this.rpc('session/new', { cwd, mcpServers: [] })
    const options = s.configOptions?.find(o => o.id === 'model')
    const models = options?.options?.flatMap(o => o.options ?? [o]).map(o => ({ name: o.name, id: o.value })) ??
      s.models?.availableModels?.map(m => ({ name: m.name, id: m.modelId })) ?? []
    const gemini = models.filter(m => /gemini/i.test(m.name))
    const selected = gemini.find(m => /flash/i.test(m.name)) ?? gemini[0]
    check(selected?.id && s.sessionId, '未能从 ACP 确认 Gemini 订阅模型')
    if (options) {
      const res = await this.rpc('session/set_config_option', { sessionId: s.sessionId, configId: 'model', value: selected.id })
      check(res.configOptions?.find(o => o.id === 'model')?.currentValue === selected.id, '模型切换未核实')
    } else {
      await this.rpc('session/set_model', { sessionId: s.sessionId, modelId: selected.id })
    }
    if (s.modes?.currentModeId && s.modes.currentModeId !== 'default') {
      await this.rpc('session/set_mode', { sessionId: s.sessionId, modeId: 'default' })
    }
    return { id: s.sessionId, model: selected.name }
  }

  async prompt(sessionId, text) {
    const turn = { text: '', tools: 0 }
    this.turns.set(sessionId, turn)
    try {
      const r = await this.rpc('session/prompt', { sessionId, prompt: [{ type: 'text', text }] })
      check(r.stopReason === 'end_turn' && !turn.tools, 'ACP 非正常结束或尝试工具调用，停止本轮')
      const usage = r.usage
      const tokens = Number.isSafeInteger(usage?.totalTokens) ? usage.totalTokens : null
      return { text: turn.text, tokens, usage: usage ?? null }
    } finally {
      this.turns.delete(sessionId)
    }
  }
}

export function antigravity() {
  throw new Error('历史验收客户端已停用，不能接入日常客户端目录')
}
