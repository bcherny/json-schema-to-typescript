/**
 * What depends on the JSON Schema draft that a schema is written for, going by its `$schema`. Most
 * keywords mean the same in every draft that has them, so they need no entry here.
 */

/** Drafts 3 and 4: https://json-schema.org/draft-04/json-schema-core#rfc.section.7.2 */
const LEGACY_ID = /^https?:\/\/json-schema\.org\/draft-0[34]\//

/**
 * The keyword that identifies a schema. Draft 6 renamed `id` to `$id`, and either is just an unknown
 * keyword in the drafts that spell it the other way: https://json-schema.org/draft-06/json-schema-release-notes
 */
export function idKeyword($schema: unknown): 'id' | '$id' {
  return typeof $schema === 'string' && LEGACY_ID.test($schema) ? 'id' : '$id'
}
