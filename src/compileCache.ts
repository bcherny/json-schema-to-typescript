import * as nodeModule from 'module'
import {homedir} from 'os'
import {join} from 'path'

// Has Node keep the compiled code of the modules loaded from here on, for the next run to start faster. The command
// line imports this first. In the user's own folder: Node's default is one for temporary files, where another user of
// the machine could leave code. NODE_COMPILE_CACHE sets another folder, and NODE_DISABLE_COMPILE_CACHE=1 turns it off.
try {
  const {XDG_CACHE_HOME, LOCALAPPDATA} = process.env
  const caches = XDG_CACHE_HOME || (process.platform === 'win32' && LOCALAPPDATA) || join(homedir(), '.cache')
  nodeModule.enableCompileCache?.(join(caches, 'json-schema-to-typescript'))
} catch {
  // (no home)
}
