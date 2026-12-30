import { readFileSync } from 'node:fs'
import { check } from '../common.js'

// Fixture replies only. Real Codex tools, scheduler and T05 are still used.
export class Offline {
  async create(_cwd, role) { return { id: 'fixture-' + role, model: '离线样本' } }
  async prompt(_id, _text, step, input) {
    let text
    switch (step) {
      case 'plan':
        text = JSON.stringify({ developer: '制作夜航观星时刻表，突出山脊、月亮和三项计划。', reviewer: '核对静态页面、三个时刻、跳转目标和移动端布局。' })
        break
      case 'build':
        text = readFileSync(new URL('../../fixtures/night.html', import.meta.url), 'utf8')
        break
      case 'review': {
        const valid = input.page.includes('href="#schedule"') && input.page.includes('id="schedule"')
        text = JSON.stringify({ verdict: valid ? 'pass' : 'return',
          summary: valid ? '观测计划齐全，链接与目标匹配。' : '按钮指向不存在的 #schedule-v0，应改为 #schedule。' })
        break
      }
      case 'fix':
        text = JSON.stringify({ from: '#schedule-v0', to: '#schedule' })
        break
      case 'close':
        text = '夜航单页已交付。原作者已修复计划跳转，复审通过，写后核验一致。'
        break
      default: check(false, '未知任务')
    }
    return { text, tokens: null, usage: null }
  }
  close() {}
}
