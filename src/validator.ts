import {KEYWORDS} from './keywords'
import {describeValue} from './resolver'
import {Intersection, JSONSchema, LinkedJSONSchema, NormalizedJSONSchema} from './types/JSONSchema'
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
// Published schemas (nx's and wrangler's, say) also hold a text there: what to use instead. A boolean
// in quotes is not such a text.
rules.set('deprecated must be a boolean, or a text that says what to use instead', ({deprecated}) => {
  return (
    deprecated === undefined ||
    typeof deprecated === 'boolean' ||
    (typeof deprecated === 'string' && !/^\s*(true|false)\s*$/i.test(deprecated))
  )
})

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
 * they are not. Let through on purpose: `null`, which is what a key with nothing after it holds in
 * YAML (for `type` it reads as `"null"`), and an empty list for `properties`, which is how PHP
 * writes an empty map.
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
  {
    keyword: 'properties',
    expected: 'an object',
    isValid: _ => _ === undefined || (typeof _ === 'object' && !(Array.isArray(_) && _.length)),
  },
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

/** Says where the mistake is as far as that is known where it is found: callers add the rest */
export class MalformedKeywordError extends UserError {
  constructor(
    private readonly problem: string,
    private readonly key?: string,
    private readonly file?: string,
  ) {
    const where = [key && `at key "${key}"`, file && `in file "${file}"`].filter(Boolean).join(' ')
    super(where ? `${problem} (${where})` : problem)
  }
  /** The same error, with what it doesn't say yet */
  within({key, file}: {key?: string; file?: string}): MalformedKeywordError {
    return new MalformedKeywordError(this.problem, this.key ?? key, this.file ?? file)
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
  /** Whether this is a schema for one of the types in a list, which draft 3 allows to be a schema */
  isPerTypeCopy = false,
): void {
  for (const {keyword, expected, isValid, isValidItem} of EXPECTED) {
    // `tsType` says what the type is, whatever the keywords next to it hold
    if (!(keyword in schema) || (schema.tsType && keyword !== 'description')) {
      continue
    }
    const value: unknown = schema[keyword]
    let found: string
    if (isValidItem && Array.isArray(value)) {
      const wrong = value.findIndex(_ => !isValidItem(_))
      if (wrong === -1) {
        continue
      }
      found = `a list with ${describeValue(value[wrong])} in it`
    } else {
      if (isValid(value) || (isPerTypeCopy && keyword === 'type' && isPlainObject(value))) {
        continue
      }
      found = describeValue(value)
    }
    throw new MalformedKeywordError(`${keyword} must be ${expected}, but it is ${found}`, name)
  }
}

/**
 * True for a definition that is no schema itself, but a group of them under names that are
 * keywords too: `{type: {…}, name: {…}}`, for `$ref`s to `#/definitions/common/type`. Groups can
 * hold groups, under a name such as `items` too.
 */
export function isDefinitionGroup(definition: unknown, seen = new Set<unknown>()): boolean {
  if (!isPlainObject(definition) || seen.has(definition)) {
    return false
  }
  seen.add(definition)
  const group = definition as LinkedJSONSchema
  // (`applySchemaTyping` may have moved the `description`)
  const members: unknown[] = [
    group.description ?? (group as NormalizedJSONSchema)[Intersection]?.description,
    group.enum,
    group.tsEnumNames,
  ]
  return (
    !group.tsType &&
    (members.concat(group.type).some(isSchema) ||
      [group.items, group.additionalItems, group.additionalProperties, group.not].some(_ => isDefinitionGroup(_, seen)))
  )
}

function isSchema(value: unknown): boolean {
  if (!isPlainObject(value)) {
    return false
  }
  const keywords = Object.keys(value as object)
  return !keywords.length || keywords.some(_ => Object.prototype.hasOwnProperty.call(KEYWORDS, _))
}
