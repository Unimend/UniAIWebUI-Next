// Historical entry point: status only, no client invocation.
import {clients} from './providers/official.js'
for (const item of clients()) console.log(item.name, item.detail)
