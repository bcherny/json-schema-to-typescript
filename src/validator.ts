import type {Options} from './'
import {SCHEMA_HOLDING_KEYWORDS} from './keywords'
import {describeValue} from './resolver'
import {JSONSchema, LinkedJSONSchema} from './types/JSONSchema'
import {isPlainObject, traverse} from './utils'

type Rule = (schema: JSONSchema) => boolean | void
const rules = new Map<string, Rule>()

rules.set('Enum members and tsEnumNames must be of the same length', schema => {
  if (
    Array.isArray(schema.enum) &&
    Array.isArray(schema.tsEnumNames) &&
    schema.enum.length !== schema.tsEnumNames.length
  ) {
    return false
  }
})

// Two members of one enum cannot share a name (TS2300 "Duplicate identifier")
rules.set('tsEnumNames must not contain duplicates', schema => {
  if (Array.isArray(schema.tsEnumNames)) {
    return new Set(schema.tsEnumNames).size === schema.tsEnumNames.length
  }
})

rules.set('When both maxItems and minItems are present, maxItems >= minItems', schema => {
  const {maxItems, minItems} = schema
  if (typeof maxItems === 'number' && typeof minItems === 'number') {
    return maxItems >= minItems
  }
})

rules.set('When maxItems exists, maxItems >= 0', schema => {
  const {maxItems} = schema
  if (typeof maxItems === 'number') {
    return maxItems >= 0
  }
})

rules.set('When minItems exists, minItems >= 0', schema => {
  const {minItems} = schema
  if (typeof minItems === 'number') {
    return minItems >= 0
  }
})

// The spec asks for a boolean (https://json-schema.org/draft/2020-12/json-schema-validation#section-9.3).
// Published schemas (nx's and wrangler's, say) also hold a text there: what to use instead.
rules.set('deprecated must be a boolean, or a text that says what to use instead', schema => {
  return ['boolean', 'string', 'undefined'].includes(typeof schema.deprecated)
})

/**
 * What a keyword's value has to be, for the keywords that this tool would otherwise read as
 * something they are not. Let through on purpose: `null`, which is what a key with nothing after
 * it holds in YAML (for `type` it reads as `"null"`), and an empty list for `properties`, which is
 * how PHP writes an empty map.
 */
const EXPECTED: ReadonlyArray<{
  keyword: string
  expected: string
  /** Whether the value will do (asked of a list only if there is no `isValidItem`) */
  isValid(value: unknown): boolean
  /** Whether a list may hold this, if a list will do */
  isValidItem?(item: unknown): boolean
}> = [
  // https://json-schema.org/draft/2020-12/json-schema-validation#section-9.1
  {keyword: 'description', expected: 'a string', isValid: _ => _ == null || typeof _ === 'string'},
  // https://json-schema.org/draft/2020-12/json-schema-validation#section-6.1.2
  {keyword: 'enum', expected: 'an array', isValid: () => false, isValidItem: () => true},
  // https://json-schema.org/draft/2020-12/json-schema-core#section-10.3.2.1
  {keyword: 'properties', expected: 'an object', isValid: _ => _ === undefined || isMap(_)},
  // https://json-schema.org/draft/2020-12/json-schema-validation#section-6.1.1
  {
    keyword: 'type',
    expected: '"array", "boolean", "integer", "null", "number", "object" or "string", or a list of these',
    isValid: _ => _ === undefined || TYPE_NAMES.has(_),
    // Draft 3 also allowed schemas in the list (section 5.1): this tool reads each as any object
    isValidItem: _ => TYPE_NAMES.has(_) || isPlainObject(_),
  },
  // This library's own
  {
    keyword: 'tsEnumNames',
    expected: 'an array of strings',
    isValid: () => false,
    isValidItem: _ => typeof _ === 'string',
  },
]

// `any` was a type in draft 3, which also allowed custom ones; those are not supported, as they read like typos:
// https://datatracker.ietf.org/doc/html/draft-zyp-json-schema-03#section-5.1
const TYPE_NAMES = new Set<unknown>(['any', 'array', 'boolean', 'integer', 'null', 'number', 'object', 'string', null])

/** What is wrong with the schema's own keywords */
function malformedKeywords(schema: Record<string, unknown>): string[] {
  return EXPECTED.flatMap(({keyword, expected, isValid, isValidItem}) => {
    // `tsType` says what the type is, whatever the keywords next to it hold
    if (!(keyword in schema) || (schema.tsType && keyword !== 'description')) {
      return []
    }
    const value = schema[keyword]
    if (!isValidItem || !Array.isArray(value)) {
      return isValid(value) ? [] : [`${keyword} must be ${expected}, but it is ${describeValue(value)}`]
    }
    const wrong = value.findIndex(_ => !isValidItem(_))
    return wrong === -1
      ? []
      : [`${keyword} must be ${expected}, but it is a list with ${describeValue(value[wrong])} in it`]
  })
}

function isMap(value: unknown): boolean {
  return typeof value === 'object' && !(Array.isArray(value) && value.length)
}

const HOLDS = new Map<string, string>(SCHEMA_HOLDING_KEYWORDS)

/**
 * Visits each schema that gets a type, once, with the key it is held under (if in a map or list).
 * What `traverse` also visits is not judged:
 * - what is under an unknown keyword or in a `const`, which can be anything
 *   (https://json-schema.org/draft/2020-12/json-schema-core#section-4.3.1)
 * - what is next to a `tsType`, which decides the type on its own. (All but `properties`: a schema
 *   composed with this one may require one of them, and looks up its type.)
 * - definitions that nothing uses. The ones in use are visited in place of the `$ref`s to them,
 *   which are dereferenced by now. `onDefinitions` is told of each map of definitions.
 */
function eachTypedSchema(
  schema: unknown,
  visit: (schema: Record<string, unknown>, key: string | null) => void,
  onDefinitions: (definitions: object) => void,
  key: string | null,
  seen: Set<unknown>,
): void {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema) || seen.has(schema)) {
    return
  }
  seen.add(schema)
  visit(schema as Record<string, unknown>, key)
  const {tsType} = schema as JSONSchema
  for (const [keyword, value] of Object.entries(schema)) {
    const holds = HOLDS.get(keyword)
    if (holds === undefined || !value || typeof value !== 'object') {
      continue
    }
    if (keyword === 'definitions' || keyword === '$defs') {
      onDefinitions(value)
    } else if (tsType && keyword !== 'properties') {
      continue
    } else if (holds === 'schemaMap' || Array.isArray(value)) {
      Object.entries(value).forEach(([key, child]) => eachTypedSchema(child, visit, onDefinitions, key, seen))
    } else {
      eachTypedSchema(value, visit, onDefinitions, null, seen)
    }
  }
}

export function validate(
  schema: LinkedJSONSchema,
  filename: string,
  options: Pick<Options, 'unreachableDefinitions'> = {unreachableDefinitions: false},
): string[] {
  // All rules share one walk over the schema; errors are still listed rule by rule
  const checks = [...rules].map(([ruleName, rule]) => ({ruleName, rule, errors: [] as string[]}))
  traverse(schema, (schema, key) => {
    for (const {ruleName, rule, errors} of checks) {
      if (rule(schema) === false) {
        errors.push(`Error at key "${key}" in file "${filename}": ${ruleName}`)
      }
    }
  })
  const malformed: string[] = []
  const seen = new Set<unknown>()
  const definitions: object[] = []
  const judge = (schema: unknown, key: string | null, isUnused: boolean) =>
    eachTypedSchema(
      schema,
      (schema, key) => {
        // Unused definitions may be grouped (`{common: {type: {…}, name: {…}}}`, for
        // `#/definitions/common/type`): a `type` that holds a schema is a member of a group
        const {type, ...rest} = schema
        const at = key === null ? '' : ` at key "${key}"`
        const errors = malformedKeywords(isUnused && isPlainObject(type) ? rest : schema)
        malformed.push(...errors.map(_ => `Error${at} in file "${filename}": ${_}`))
      },
      _ => definitions.push(_),
      key,
      seen,
    )
  judge(schema, null, false)
  if (options.unreachableDefinitions) {
    // (this adds to the list as it finds definitions in definitions)
    for (const map of definitions) {
      Object.entries(map).forEach(([key, definition]) => judge(definition, key, true))
    }
  }
  return [...checks.flatMap(_ => _.errors), ...malformed]
}
