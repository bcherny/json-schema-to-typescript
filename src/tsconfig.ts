import {fs, path} from './node'
import {isPlainObject} from './objects'

/** Either of these allows it: https://www.typescriptlang.org/tsconfig/#allowImportingTsExtensions */
const ALLOW_TS_IMPORTS = ['allowImportingTsExtensions', 'rewriteRelativeImportExtensions']

/**
 * Whether files in `directory` can import `./person.ts`, which plain Node needs. TypeScript only takes `./person.js`,
 * unless the `tsconfig.json` allows the other. Without one, nothing is in the way
 */
export function canImportTypeScript(directory: string): boolean {
  if (!fs) {
    return false
  }
  for (let folder = path.resolve(directory); ; folder = path.dirname(folder)) {
    const names = ifThere(() => fs!.readdirSync(folder)) ?? []
    if (names.includes('tsconfig.json')) {
      const options = optionsOf(path.resolve(folder, 'tsconfig.json'))
      return ALLOW_TS_IMPORTS.some(_ => options[_] === true)
    }
    if (names.some(_ => /^tsconfig\..*json$/.test(_))) {
      return false // (whichever is used, we can't tell)
    }
    if (folder === path.dirname(folder)) {
      return true
    }
  }
}

/** The `compilerOptions` of a `tsconfig.json`, with those that it extends */
function optionsOf(file: string, seen: string[] = []): Record<string, unknown> {
  const text = ifThere(() => fs!.readFileSync(file, 'utf8'))
  const config = text === undefined || seen.includes(file) ? undefined : parse(text)
  if (!isPlainObject(config)) {
    return {}
  }
  const {compilerOptions, extends: bases = []} = config as Record<string, unknown>
  const inherited = [bases]
    .flat()
    .filter(_ => typeof _ === 'string')
    .map(_ => findBase(_, path.dirname(file)))
    .map(_ => (_ === undefined ? {} : optionsOf(_, [...seen, file])))
  return Object.assign({}, ...inherited, isPlainObject(compilerOptions) ? compilerOptions : {})
}

/** What `extends` leads to: a path, or a file in a package */
function findBase(name: string, directory: string): string | undefined {
  const find = (file: string) =>
    [file, `${file}.json`, path.resolve(file, 'tsconfig.json')].find(_ => ifThere(() => fs!.statSync(_))?.isFile())
  if (/^\.\.?(?:[\\/]|$)/.test(name) || path.resolve(name) === name) {
    return find(path.resolve(directory, name))
  }
  for (let folder = directory; ; folder = path.dirname(folder)) {
    const found = find(path.resolve(folder, 'node_modules', name))
    if (found !== undefined || folder === path.dirname(folder)) {
      return found
    }
  }
}

/** JSON that can have comments and trailing commas */
function parse(text: string): unknown {
  const json = text
    .replace(/^\uFEFF/, '')
    .replace(/("(?:\\.|[^"\\])*")|\/\/.*|\/\*[^]*?\*\//g, (_, string = '') => string)
    .replace(/("(?:\\.|[^"\\])*")|,(?=\s*[}\]])/g, (_, string = '') => string)
  return ifThere(() => JSON.parse(json))
}

function ifThere<T>(read: () => T): T | undefined {
  try {
    return read()
  } catch {
    return undefined
  }
}
