import {JSON_DATA_KEYWORDS} from './keywords'
import {inDocumentPointerValue} from './pointer'
import {isPlainObject} from './objects'
import {HOLDS} from './references'

/** The drafts that validators can hand their schema over for, by the names that https://standardschema.dev/json-schema gives them */
export type Target = 'draft-07' | 'draft-2020-12'

type Node = Record<string, unknown>

const [OLD, NEW]: Target[] = ['draft-07', 'draft-2020-12']

/** Keywords that only one of the drafts has, or none */
const TARGETS = new Map<string, Target[]>([
  ...['$anchor', '$dynamicAnchor', '$dynamicRef', 'dependentSchemas'].map(only(NEW)),
  ...['maxContains', 'minContains', 'prefixItems', 'unevaluatedItems', 'unevaluatedProperties'].map(only(NEW)),
  ...['$recursiveAnchor', '$recursiveRef', 'extends'].map(only()),
])

function only(...targets: Target[]): (keyword: string) => [string, Target[]] {
  return keyword => [keyword, targets]
}

/** Those of draft 3, which nobody reads in a schema that says that it is for a later one */
const OLDEST = new Set(['disallow', 'divisibleBy'])

/**
 * For each draft that would read a schema in another way than we do, the first keyword that is why.
 *
 * Keywords beside a `$ref` are no reason, though draft 7 ignores them: we don't, nor does Ajv. Those in a definition
 * that nothing uses are, as Ajv refuses a schema with a mistake in it.
 *
 * @param root what `exportSchema` returns
 */
export function findMisfits(root: unknown): Partial<Record<Target, string>> {
  const misfits: Partial<Record<Target, string>> = {}
  const $schema = isPlainObject(root) ? String((root as Node).$schema) : ''
  const isLater = /draft-0[4-9]|draft\/20\d\d/.test($schema)
  const used = new Set<string>()
  /** Whether a `$ref` can lead to more than its path says, as there are names for schemas */
  let hasNamedRefs = false
  let seen = new Set<unknown>()
  const visit = (value: unknown, isMap: boolean): void => {
    if (typeof value !== 'object' || value === null || seen.has(value)) {
      return
    }
    seen.add(value)
    if (Array.isArray(value) || isMap) {
      return Object.values(value).forEach(_ => visit(_, false))
    }
    const node = value as Node
    for (const [key, held] of Object.entries(node)) {
      used.add(key)
      const targets = isLater && OLDEST.has(key) ? [OLD, NEW] : targetsOf(key, held, node === root)
      for (const target of [OLD, NEW]) {
        if (!targets.includes(target)) {
          misfits[target] ??= key
        }
      }
      const holds = HOLDS.get(key)
      if (holds || (hasNamedRefs && !JSON_DATA_KEYWORDS.has(key))) {
        visit(held, holds === 'map')
      }
    }
    hasNamedRefs ||= node !== root && typeof node.$id === 'string'
    if (typeof node.$ref === 'string') {
      hasNamedRefs ||= !/^#(\/|$)/.test(node.$ref)
      // (what is there can be under a keyword that holds no schemas)
      if (node.$ref.startsWith('#/')) {
        visit(inDocumentPointerValue(root, node.$ref), false)
      }
    }
  }
  visit(root, false)
  if (hasNamedRefs) {
    // They can lead to anywhere, also to what is under a keyword that holds no schemas
    seen = new Set()
    visit(root, false)
    if (isPlainObject(root) && typeof (root as Node).id === 'string') {
      misfits[OLD] ??= 'id'
      misfits[NEW] ??= 'id'
    }
  }
  // (from 2020-12 on, an item that `contains` is about counts as evaluated)
  if ($schema.includes('2019-09') && used.has('contains') && used.has('unevaluatedItems')) {
    misfits[NEW] ??= 'unevaluatedItems'
  }
  return misfits
}

function targetsOf(key: string, value: unknown, isRoot: boolean): Target[] {
  switch (key) {
    case '$id':
      return typeof value === 'string' && value.includes('#') && !value.endsWith('#') ? [OLD] : [OLD, NEW]
    case 'dependencies':
    case 'dependentRequired': // (in draft 3, a name can be alone)
      return isPlainObject(value) && Object.values(value as Node).some(_ => typeof _ === 'string')
        ? []
        : [key === 'dependencies' ? OLD : NEW]
    case 'id': // (in draft 4, for `$id`. That of the whole schema is left out)
      return typeof value === 'string' && !isRoot ? [] : [OLD, NEW]
    case 'items':
      return Array.isArray(value) ? [OLD] : [OLD, NEW]
    case 'exclusiveMaximum':
    case 'exclusiveMinimum':
      return typeof value === 'boolean' ? [] : [OLD, NEW]
    case 'nullable': // (from OpenAPI)
      return value === true ? [] : [OLD, NEW]
    case 'required':
      return Array.isArray(value) ? [OLD, NEW] : []
    case 'type': // (in draft 3)
      return [value].flat().some(_ => _ === 'any' || typeof _ === 'object') ? [] : [OLD, NEW]
    default:
      return OLDEST.has(key) ? [] : (TARGETS.get(key) ?? [OLD, NEW])
  }
}
