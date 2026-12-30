import assert from 'node:assert/strict'
import {dirname} from 'node:path'
import {sandboxProfile} from '../../src/providers/native-isolation.js'

const literal=path=>'(literal '+JSON.stringify(path)+')'
const sub=path=>'(subpath '+JSON.stringify(path)+')'

export function offlineProfile(handle,binary) {
  assert.equal(handle.zone,'test')
  assert.ok(['codex','gemini'].includes(handle.client))
  const base=sandboxProfile(handle)
  for (const rule of ['(deny default)','(deny network*)','(deny mach-lookup)','(deny process-fork)'])
    assert.ok(base.includes(rule),'缺少系统隔离限制')
  const metadata=new Set(['/', '/usr','/usr/bin','/usr/share','/private','/private/etc','/etc','/dev'])
  for (const root of [handle.root,dirname(binary)]) {
    for (let path=root;path!==dirname(path);path=dirname(path)) metadata.add(path)
  }
  const system='(subpath "/usr/lib") (subpath "/System/Library")'
  // The vendor executable is the only user-tree file allowed. The system
  // loader needs its own read-only shared libraries, not a general system
  // profile, keychain access, process creation or a personal home directory.
  const profile=[
    base.includes('(import "dyld-support.sb")')?base:base.replace('(deny default)','(deny default)\n(import "dyld-support.sb")'),
    '(allow process-exec '+literal(binary)+')',
    '(allow file-map-executable '+literal(binary)+' '+system+')',
    '(allow file-read* file-test-existence '+literal(binary)+' '+system+' (subpath "/usr/share")',
    ' (literal "/dev/null") (literal "/dev/random") (literal "/dev/urandom") (literal "/private/etc/localtime"))',
    '(allow file-write-data (literal "/dev/null"))',
    '(allow file-read-metadata file-test-existence '+[...metadata].map(literal).join(' ')+')',
    '(allow file-test-existence '+[handle.cwd,handle.home,handle.tmp,handle.config,handle.sqlite,handle.xdg].map(sub).join(' ')+')',
    '(allow sysctl-read)','(allow process-info* (target self))','(allow signal (target self))',
    '(deny file-read* file-write* (subpath "/System/Library/Keychains") (subpath "/Library/Keychains"))',
    '(deny network*)','(deny mach-lookup)','(deny process-fork)',
    ...(handle.client==='codex' ? [
    // CFPreferencesAppSynchronize is mandatory for the official policy check.
    // Permit synchronization only. No user preferences or Keychain access.
    '(allow ipc-posix-shm-read* (ipc-posix-name-prefix "apple.cfprefs."))',
    '(allow mach-lookup (global-name "com.apple.cfprefsd.daemon") (global-name "com.apple.cfprefsd.agent"))',
    ]:[]),
    '(deny user-preference-read user-preference-write)'
  ].join('\n')
  return profile
}
