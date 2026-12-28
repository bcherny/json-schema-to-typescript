import {existsSync, readdirSync, readFileSync} from 'fs'
import {createRequire} from 'module'
import {dirname, join, resolve} from 'path'
import type {Options} from './'
import {hasOwn} from './utils'

/**
 * The Prettier config that applies to the file being written (so `overrides` keyed to *.ts /
 * *.d.ts apply and ones keyed to *.json do not), under any explicit --style flags. The output is
 * read by the Prettier that is installed there, since a config can be in many formats, or a package. No Prettier, no
 * config.
 */
export async function styleFor(outputPath: string, argv: Partial<Options>): Promise<Options['style']> {
  const path = resolve(process.cwd(), outputPath)
  // Prettier takes longer to load than most schemas take to compile
  if (!mayHavePrettierConfig(dirname(path))) {
    return argv.style ?? {}
  }
  return {...(await loadPrettier(path)?.resolveConfig(path)), ...argv.style}
}

/** Many schemas can have one output directory, and that can have many files. Prettier keeps what it finds as well */
const known = new Map<string, boolean>()

/** Whether there is a file in a directory, or one that it is in, that may hold a Prettier config */
function mayHavePrettierConfig(directory: string): boolean {
  let found = known.get(directory)
  if (found === undefined) {
    const parent = dirname(directory)
    found = holdsPrettierConfig(directory) || (parent !== directory && mayHavePrettierConfig(parent))
    known.set(directory, found)
  }
  return found
}

/** https://prettier.io/docs/configuration */
function holdsPrettierConfig(directory: string): boolean {
  let names: string[]
  try {
    names = readdirSync(directory)
  } catch {
    // Not made yet; or one that can't be listed, where Prettier may still find a file by its name
    return existsSync(directory)
  }
  return names.some(name => {
    if (name !== 'package.json') {
      return /^(\.prettierrc|prettier\.config\.|package\.yaml$)/.test(name)
    }
    try {
      return hasOwn(JSON.parse(readFileSync(join(directory, name), 'utf-8')), 'prettier')
    } catch {
      return true // (for Prettier to say what is wrong with it)
    }
  })
}

type Prettier = {resolveConfig(path: string): Promise<Options['style'] | null>}

/** The Prettier that a file at `path`, or else in the working directory, can import, if any */
function loadPrettier(path: string): Prettier | undefined {
  for (const from of [path, join(process.cwd(), 'schema.json')]) {
    const projectRequire = createRequire(from)
    try {
      projectRequire.resolve('prettier')
    } catch {
      continue
    }
    return projectRequire('prettier')
  }
}
