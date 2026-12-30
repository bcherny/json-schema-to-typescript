import {inDocumentPointerValue} from './pointer'
import {HOLDS} from './references'

/** The drafts that validators can hand their schema over for, by the names that https://standardschema.dev/json-schema gives them */
export type Target = 'draft-07' | 'draft-2020-12'

type Node = Record<string, unknown>

const [OLD, NEW]: Target[] = ['draft-07', 'draft-2020-12']

/** Keywords that only one of the drafts has, or none */
const TARGETS = new Map<string, Target[]>([
  ...['$anchor', '$dynamicAnchor', '$dynamicRef', 'dependentRequired', 'dependentSchemas'].map(only(NEW)),
  ...['maxContains', 'minContains', 'prefixItems', 'unevaluatedItems', 'unevaluatedProperties'].map(only(NEW)),
  ['dependencies', [OLD]],
  ...['$recursiveAnchor', '$recursiveRef', 'disallow', 'divisibleBy', 'extends'].map(only()),
])

function only(...targets: Target[]): (keyword: string) => [string, Target[]] {
  return keyword => [keyword, targets]
}

/**
 * For each draft that would read a schema in another way than we do, the first keyword that is why.
 *
 * Keywords beside a `$ref` are no reason, though draft 7 ignores them: we don't, nor does Ajv.
 *
 * @param root what `exportSchema` returns
 */
export function findMisfits(root: unknown): Partial<Record<Target, string>> {
  const misfits: Partial<Record<Target, string>> = {}
  const seen = new Set<unknown>()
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
      const targets = targetsOf(key, held)
      for (const target of [OLD, NEW]) {
        if (!targets.includes(target)) {
          misfits[target] ??= key
        }
      }
      if (HOLDS.has(key)) {
        visit(held, HOLDS.get(key) === 'map')
      }
    }
    // (what is there can be under a keyword that holds no schemas)
    if (typeof node.$ref === 'string' && node.$ref.startsWith('#/')) {
      visit(inDocumentPointerValue(root, node.$ref), false)
    }
  }
  visit(root, false)
  return misfits
}

function targetsOf(key: string, value: unknown): Target[] {
  switch (key) {
    case '$id':
      return typeof value === 'string' && value.includes('#') && !value.endsWith('#') ? [OLD] : [OLD, NEW]
    case 'id': // (in draft 4, for `$id`)
      return typeof value === 'string' ? [] : [OLD, NEW]
    case 'items':
      return Array.isArray(value) ? [OLD] : [OLD, NEW]
    case 'exclusiveMaximum':
    case 'exclusiveMinimum':
    case 'required': // (in draft 3)
      return typeof value === 'boolean' ? [] : [OLD, NEW]
    case 'nullable': // (from OpenAPI)
      return value === true ? [] : [OLD, NEW]
    case 'type': // (in draft 3)
      return [value].flat().some(_ => _ === 'any' || typeof _ === 'object') ? [] : [OLD, NEW]
    default:
      return TARGETS.get(key) ?? [OLD, NEW]
  }
}
