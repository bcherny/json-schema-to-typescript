/*
 * Files for the library in a browser, which has none: it asks `process` for Node's modules, so this has to be imported
 * before it. With files, the examples in the docs can have several schemas, and errors show the same as on the command line.
 */

const files = new Map<string, string>()

/** @param contents by path, relative to `/` */
export function setFiles(contents: Record<string, string>): void {
  files.clear()
  for (const [path, text] of Object.entries(contents)) {
    files.set(`/${path}`, text)
  }
}

function read(path: string, encoding?: string): string | Uint8Array {
  const text = files.get(path.startsWith('/') ? path : `/${path}`)
  if (text === undefined) {
    throw Object.assign(new Error(`there is no file "${path.replace(/^\//, '')}" here`), {code: 'ENOENT'})
  }
  return encoding ? text : new TextEncoder().encode(text)
}

const modules: Record<string, unknown> = {
  fs: {
    promises: {readFile: async (path: string) => read(path)},
    readFileSync: read,
    readdirSync: (path: string) => {
      const folder = path.replace(/\/?$/, '/')
      return [...files.keys()]
        .filter(_ => _.lastIndexOf('/') === folder.length - 1 && _.startsWith(folder))
        .map(_ => _.slice(folder.length))
    },
    statSync: (path: string) => (files.has(path) ? {isFile: () => true, size: files.get(path)!.length} : undefined),
  },
  url: {fileURLToPath: (url: string) => decodeURIComponent(new URL(url).pathname)},
}

Object.assign(globalThis, {process: {getBuiltinModule: (name: string) => modules[name]}})
