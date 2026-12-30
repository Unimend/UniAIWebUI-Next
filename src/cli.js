import {prepareInstallation} from './installation.js'
import { HISTORY, check } from './common.js'
import { CodexExecutor } from './executor/codex.js'
import { Store } from './runtime/store.js'
import { Workflow } from './runtime/workflow.js'
import { Offline } from './clients/offline.js'
import { decide, reconcile, submit } from './executor/commit.js'

const [cmd, ...args] = process.argv.slice(2)
if (cmd==='gemini') {
  console.error('历史验收订阅入口已停用，保留离线样例与只读核验。')
  process.exit(1)
}
process.umask(0o077)
prepareInstallation()
const store = new Store()
async function start() {
  check(!args.length || (args.length === 1 && args[0] === '--approve-sample'), '未知离线参数')
  const run = store.create('offline')
  const record = run.record
  run.record = (kind, data) => {
    const seq = record(kind, data)
    if (['prompt','reply','review','closed','verified','session'].includes(kind)) {
      console.log(seq, kind, data.role ?? '', data.step ?? '', data.model ?? '', data.summary ?? '',
        kind === 'reply' ? data.ms + 'ms · ' + (data.tokens ?? '未知') + ' Token' : '')
    }
    return seq
  }
  console.log('批次', run.id, '\n目录', run.path)
  let client
  try {
    const executor = new CodexExecutor(run.priv)
    run.record('probe', executor.probe())
    client = new Offline()
    const workflow = new Workflow(run, client, executor)
    const revision = await workflow.prepare()
    console.log('待批准', revision, '\n候选', run.version(2) + '/index.html')
    if (!args.length) {
      console.log('node src/cli.js approve', run.id, revision)
      return
    }
    decide(run, revision, true)
    submit(run, revision)
    await workflow.finish()
    console.log('交付', run.sample + '/index.html')
  } catch (e) {
    run.record('blocked', { summary: e.message })
    throw e
  } finally { client?.close() }
}

try {
  if (cmd === 'probe') console.log(new CodexExecutor(HISTORY).probe())
  else if (cmd==='offline') await start()
  else if (['approve','reject','reconcile'].includes(cmd)) {
    const [id, revision] = args
    const run = store.open(id)
    if (cmd === 'reconcile') console.log('核验版本', reconcile(run))
    else {
      check(run.mode === 'offline', '真实模式仅允许交互式批准')
      if (!run.last('decision') || cmd === 'reject') decide(run, revision, cmd === 'approve')
      if (cmd === 'approve') {
        console.log(submit(run, revision))
        if (!run.last('closed')) {
          const workflow = new Workflow(run, new Offline())
          workflow.sessions.manager = { id: run.manager }
          await workflow.finish()
        }
      }
    }
  } else throw new Error('请执行 npm run demo、npm run probe 或 npm run prepare-sample')
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
} finally { store.close() }
