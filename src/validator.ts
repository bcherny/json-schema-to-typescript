import {describeValue} from './resolver'
import {JSONSchema, LinkedJSONSchema, Unresolved} from './types/JSONSchema'
import {isPlainObject, traverse, TYPE_NAMES, UserError} from './utils'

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

rules.set('maxItems must not be less than minItems', schema => {
  const {maxItems, minItems} = schema
  if (typeof maxItems === 'number' && typeof minItems === 'number') {
    return maxItems >= minItems
  }
})

rules.set('maxItems must not be negative', schema => {
  const {maxItems} = schema
  if (typeof maxItems === 'number') {
    return maxItems >= 0
  }
})

rules.set('minItems must not be negative', schema => {
  const {minItems} = schema
  if (typeof minItems === 'number') {
    return minItems >= 0
  }
})

/** What a schema breaks, and a keyword of its own that is at fault. The first one that the rule names */
export function brokenRules(schema: JSONSchema): {rule: string; keyword: string}[] {
  return [...rules]
    .filter(([, rule]) => rule(schema) === false)
    .map(([rule]) => ({rule, keyword: /maxItems|minItems|tsEnumNames/.exec(rule)![0]}))
}

export function validate(schema: LinkedJSONSchema, filename: string): string[] {
  // All rules share one walk over the schema; errors are still listed rule by rule
  const checks = [...rules].map(([ruleName, rule]) => ({ruleName, rule, errors: [] as string[]}))
  traverse(schema, (schema, key) => {
    for (const {ruleName, rule, errors} of checks) {
      if (rule(schema) === false) {
        errors.push(`Error at key "${key}" in file "${filename}": ${ruleName}`)
      }
    }
  })
  return checks.flatMap(_ => _.errors)
}

/**
 * What a keyword's value has to be, for the keywords that would otherwise be read as something
 * they are not. Let through on purpose: `null` for `description`, `type` (which reads it as `"null"`)
 * and those for properties, as that is what a key with nothing after it holds in YAML, and an empty
 * list for `properties` and `patternProperties`, which is how PHP writes an empty map.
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
  {keyword: 'tsType', expected: 'a string', isValid: _ => !_ || typeof _ === 'string'},
  // The spec asks for a boolean: https://json-schema.org/draft/2020-12/json-schema-validation#section-9.3
  // Published schemas (nx's and wrangler's, say) also hold a text there: what to use instead. A boolean
  // in quotes is not such a text, nor is one of YAML 1.1's booleans (`no`), which is read as a string.
  {
    keyword: 'deprecated',
    expected: 'a boolean, or a text that says what to use instead',
    isValid: _ =>
      _ === undefined ||
      typeof _ === 'boolean' ||
      (typeof _ === 'string' && !/^\s*(true|false|y|n|yes|no|on|off)\s*$/i.test(_)),
  },
  // https://json-schema.org/draft/2020-12/json-schema-validation#section-6.1.2
  {keyword: 'enum', expected: 'an array', isValid: () => false, isValidItem: () => true},
  // https://json-schema.org/draft/2020-12/json-schema-core#section-10.3.2.1
  {keyword: 'properties', expected: 'an object', isValid: isMap},
  // https://json-schema.org/draft/2020-12/json-schema-core#section-10.3.2.2
  {keyword: 'patternProperties', expected: 'an object', isValid: isMap},
  // https://json-schema.org/draft/2020-12/json-schema-core#section-10.3.2.3
  {keyword: 'additionalProperties', expected: 'a schema or a boolean', isValid: isSchemaOrNothing},
  // https://json-schema.org/draft/2020-12/json-schema-core#section-11.3
  {keyword: 'unevaluatedProperties', expected: 'a schema or a boolean', isValid: isSchemaOrNothing},
  // https://json-schema.org/draft/2020-12/json-schema-core#section-10.2.1
  ...['allOf', 'anyOf', 'oneOf'].map(keyword => ({
    keyword,
    expected: 'a list of schemas',
    isValid: (_: unknown) => _ === undefined || Array.isArray(_),
  })),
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

function isMap(value: unknown): boolean {
  return value === undefined || (typeof value === 'object' && !(Array.isArray(value) && value.length))
}

function isSchemaOrNothing(value: unknown): boolean {
  return value == null || typeof value === 'boolean' || isPlainObject(value)
}

/** Says where the mistake is as far as that is known where it is found: callers add the rest */
export class MalformedKeywordError extends UserError {
  constructor(
    readonly problem: string,
    /** What is malformed, and which item of it if only one is */
    readonly keyword: string,
    readonly index?: number,
    private readonly key?: string,
    private readonly file?: string,
  ) {
    const where = [key && `at key "${key}"`, file && `in file "${file}"`].filter(Boolean).join(' ')
    super(where ? `${problem} (${where})` : problem)
  }
  /** The same error, with what it doesn't say yet */
  within({key, file}: {key?: string; file?: string}): MalformedKeywordError {
    return new MalformedKeywordError(this.problem, this.keyword, this.index, this.key ?? key, this.file ?? file)
  }
}

/**
 * Throws if there is a `$ref` that couldn't be followed in place of a keyword's value. The parser notices those in
 * place of a schema, but would read this one as a map or a list: `{properties: {$ref: "address.json#/properties"}}`
 */
export function throwIfUnresolved(value: unknown): void {
  const error = (value as LinkedJSONSchema | null | undefined)?.[Unresolved]
  if (error) {
    throw error
  }
}

/**
 * Throws if one of the schema's own keywords holds what it can't. The parser asks this of each
 * schema that it turns into a type, rather than `validate` of everything that looks like a schema:
 * a custom keyword or an unused definition may hold anything.
 */
export function checkKeywords(
  schema: LinkedJSONSchema,
  name: string | undefined,
  /**
   * Whether `type` may hold a schema. Draft 3 allows it for one of the types in a list, and in an
   * unused definition it is one of a group: `{type: {…}, name: {…}}`, for `$ref`s to
   * `#/definitions/common/type`.
   */
  typeMayBeSchema = false,
): void {
  const isGroup = typeMayBeSchema && (isPlainObject(schema.type) || typeof schema.type === 'boolean')
  for (const {keyword, expected, isValid, isValidItem} of EXPECTED) {
    if (!(keyword in schema)) {
      continue
    }
    // `tsType` says what the type is, whatever the keywords next to it hold, except for the ones printed as a comment
    const isComment = keyword === 'description' || keyword === 'deprecated'
    // Next to a schema for a `type` they say nothing, except for what still makes an enum (see `typesOfSchema`)
    const isEnum =
      (keyword === 'enum' && (schema.type as unknown) === false) ||
      ((keyword === 'enum' || keyword === 'tsEnumNames') && 'enum' in schema && 'tsEnumNames' in schema)
    if (!isComment && ((schema.tsType && keyword !== 'tsType') || (isGroup && !isEnum))) {
      continue
    }
    if (keyword === 'tsEnumNames' && !('enum' in schema)) {
      continue // it names nothing
    }
    const value: unknown = schema[keyword]
    let found: string
    let index: number | undefined
    if (isValidItem && Array.isArray(value)) {
      const wrong = value.findIndex(_ => !isValidItem(_))
      if (wrong === -1) {
        continue
      }
      index = wrong
      found = `a list with ${describeValue(value[wrong])} in it`
    } else {
      if (isValid(value)) {
        continue
      }
      throwIfUnresolved(value)
      found = describeValue(value)
    }
    throw new MalformedKeywordError(`${keyword} must be ${expected}, but it is ${found}`, keyword, index, name)
  }
}
