import { Store } from './runtime/store.js'
import { audit } from './runtime/audit.js'
import { check } from './common.js'

const store = new Store(undefined, true)
try {
  const id = process.argv[2] ?? store.list()[0]?.id
  check(id, '暂无验收批次')
  const { roles, ...summary } = audit(store.open(id))
  console.table(roles)
  console.log(summary)
} finally { store.close() }
