import type {FileInfo} from '@apidevtools/json-schema-ref-parser'
import {readdirSync} from 'fs'
import {join} from 'path'
import {JSONSchema, Options} from '../src'
import {getWithCache} from './http'

export const E2E_DIR = join(__dirname, 'e2e')

export type TestCase = {
  input: JSONSchema
  /** The case must reject: with any Error (`true`), or one whose message matches. */
  error?: true | string | RegExp
  exclude?: boolean
  only?: boolean
  options?: Partial<Options>
}

const httpWithCacheResolver = {
  order: 1,
  canRead: /^https?:/i,
  async read({url}: FileInfo) {
    return await getWithCache(url)
  },
}

export function loadTestCase(name: string): TestCase {
  return require(join(E2E_DIR, name))
}

// [filename, contents][]
function getModules(): [string, TestCase][] {
  return readdirSync(E2E_DIR)
    .filter(_ => !_.includes('.ignore.'))
    .filter(_ => /^.*\.ts$/.test(_))
    .map(_ => [_, loadTestCase(_)]) as [string, TestCase][]
}

/**
 * Exporting `const only=true` from a test case runs that case, and nothing else
 * in the suite. The other test files check this so that the narrowing applies
 * across files, not just within test/e2e.test.ts.
 */
export function hasOnly(): boolean {
  return getModules().some(_ => Boolean(_[1].only))
}

// exporting `const only=true` will only run that test
// exporting `const exclude=true` will not run that test
export function getTestCases(): [string, TestCase][] {
  const modules = getModules()
  const only = modules.find(_ => Boolean(_[1].only))
  return only ? [only] : modules.filter(_ => !_[1].exclude)
}

export function getOptions({options}: TestCase): Partial<Options> {
  const $refOptions = options?.$refOptions
  return {...options, $refOptions: {...$refOptions, resolve: {...$refOptions?.resolve, http: httpWithCacheResolver}}}
}
