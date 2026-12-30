// A local executable is not evidence of an independently authorized client.
// There is deliberately no filesystem, HOME, PATH or process discovery here.
export const tools = Object.freeze({
  codex:Object.freeze({title:'Codex',detail:'GPT 已停用，不会连接个人客户端或读取个人历史。'}),
  gemini:Object.freeze({title:'Gemini',detail:'此入口不启用真实订阅。请在独立工作台登录 Gemini。'}),
  grok:Object.freeze({title:'Grok',detail:'此入口不启用真实订阅。请在独立工作台登录 Grok。'})
})

export function installation(client) {
  return {path:null,detail:Object.hasOwn(tools,client)?tools[client].detail:'未授权的客户端'}
}

// Compatibility for older callers. No caller may turn a path into authority.
export function binary() { return null }
