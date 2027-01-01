import type * as nodePath from 'path'

/*
 * What the library uses of Node, or stands in for where there is none. Nothing but the command line imports Node's
 * modules, since bundlers for browsers stop at those.
 */

const {process} = globalThis as {process?: Partial<NodeJS.Process>}

/** Gets one of Node's modules. Undefined in a browser */
export const builtin: NodeJS.Process['getBuiltinModule'] | undefined = process?.getBuiltinModule

/** (some bundlers add a `process` that has only a part of this) */
export const cwd = (): string => process?.cwd?.() ?? '/'
export const isVerbose = (): boolean => Boolean(process?.env?.VERBOSE)
export const stdout = () => process?.stdout
export const stderr = () => process?.stderr

/** Undefined in a browser, and in a Node that is too old */
export const fs = builtin?.('fs')

/** What to say where something fails because Node is too old. (Much works on versions somewhat below the one we need) */
export const neededNode = `this version needs Node.js 22.19 or later, and you have ${process?.versions?.node}. json-schema-to-typescript@16 works on Node.js 16 to 20`

/** The same on a Node that is too old to have `getBuiltinModule`. Undefined in others, and in a browser */
export const nodeTooOld = !builtin && process?.versions?.node ? neededNode : undefined

/** Why there is no `fs` */
export const whyNoFiles = nodeTooOld ?? 'there are no files in a browser'

export const fileURLToPath = builtin?.('url')?.fileURLToPath
export const styleText = builtin?.('util')?.styleText

type Path = Pick<typeof nodePath, 'dirname' | 'extname' | 'relative' | 'resolve' | 'sep'> & {
  basename(path: string): string
}

function trimSlashes(path: string): string {
  let end = path.length
  while (end > 1 && path[end - 1] === '/') {
    end--
  }
  return path.slice(0, end)
}

/** For paths with forward slashes. Does what Node's `path.posix` does */
export const browserPath: Path = {
  sep: '/',
  basename(path) {
    const trimmed = trimSlashes(path)
    return trimmed.slice(trimmed.lastIndexOf('/') + 1)
  },
  dirname(path) {
    const trimmed = trimSlashes(path)
    const slash = trimmed.lastIndexOf('/')
    return slash < 0 ? '.' : trimmed.slice(0, Math.max(slash, 1))
  },
  extname(path) {
    const name = browserPath.basename(path)
    const dot = name.lastIndexOf('.')
    return dot > 0 && name !== '..' ? name.slice(dot) : ''
  },
  relative(from, to) {
    const [a, b] = [from, to].map(_ => browserPath.resolve(_).split('/').filter(Boolean))
    let shared = 0
    while (shared < a.length && a[shared] === b[shared]) {
      shared++
    }
    return [...a.slice(shared).map(() => '..'), ...b.slice(shared)].join('/')
  },
  resolve(...paths) {
    const names: string[] = []
    for (const path of [cwd(), ...paths]) {
      if (path.startsWith('/')) {
        names.length = 0
      }
      for (const name of path.split('/')) {
        if (name === '..') {
          names.pop()
        } else if (name && name !== '.') {
          names.push(name)
        }
      }
    }
    return `/${names.join('/')}`
  },
}

export const path: Path = builtin?.('path') ?? browserPath
