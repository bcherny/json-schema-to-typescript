import {isPlainObject} from 'lodash'
import {SCHEMA_HOLDING_KEYWORDS} from './keywords'
import {JSONSchema, LinkedJSONSchema} from './types/JSONSchema'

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

rules.set('tsEnumNames must be an array of strings', schema => {
  // (the parser reports a falsy value that is not an array, if it is used)
  if (schema.tsEnumNames) {
    return Array.isArray(schema.tsEnumNames) && schema.tsEnumNames.every(_ => typeof _ === 'string')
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

rules.set('deprecated must be a boolean', schema => {
  const typeOfDeprecated = typeof schema.deprecated
  return typeOfDeprecated === 'boolean' || typeOfDeprecated === 'undefined'
})

const HOLDS = new Map<string, string>(SCHEMA_HOLDING_KEYWORDS)

/**
 * Visits each schema once, with the key it is held under (if in a map or list). Unlike `traverse`,
 * looks only where the spec puts schemas. What is under any other key can be anything, and must not
 * be judged: "Unknown keywords SHOULD be treated as annotations"
 * (https://json-schema.org/draft/2020-12/json-schema-core#section-4.3.1). A definition kept under
 * one is reached through the (by now dereferenced) `$ref`s to it.
 */
function eachSchema(
  schema: unknown,
  visit: (schema: LinkedJSONSchema, key: string | null) => void,
  key: string | null = null,
  seen = new Set<unknown>(),
): void {
  if (!isPlainObject(schema) || seen.has(schema)) {
    return // (a boolean schema breaks no rule)
  }
  seen.add(schema)
  visit(schema as LinkedJSONSchema, key)
  for (const [keyword, value] of Object.entries(schema as LinkedJSONSchema)) {
    const holds = HOLDS.get(keyword)
    if (holds === undefined) {
      continue
    }
    if (Array.isArray(value) || (holds === 'schemaMap' && isPlainObject(value))) {
      Object.entries(value).forEach(([key, child]) => eachSchema(child, visit, key, seen))
    } else {
      eachSchema(value, visit, null, seen)
    }
  }
}

export function validate(schema: LinkedJSONSchema, filename: string): string[] {
  // All rules share one walk over the schema; errors are still listed rule by rule
  const checks = [...rules].map(([ruleName, rule]) => ({ruleName, rule, errors: [] as string[]}))
  eachSchema(schema, (schema, key) => {
    for (const {ruleName, rule, errors} of checks) {
      if (rule(schema) === false) {
        errors.push(`Error at key "${key}" in file "${filename}": ${ruleName}`)
      }
    }
  })
  return checks.flatMap(_ => _.errors)
}
