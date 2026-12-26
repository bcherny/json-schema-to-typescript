/**
 * What depends on the JSON Schema draft that a schema is written for, going by its `$schema`. Most
 * keywords mean the same in every draft that has them, so they need nothing here.
 */

/** Drafts up to 5 spell `$id` without the `$`: https://json-schema.org/draft-04/json-schema-core#rfc.section.7.2 */
const LEGACY_ID = /^https?:\/\/json-schema\.org\/draft-0[0-5]\//

/**
 * The keyword that identifies a schema: `$id`, also where there is no `$schema` to go by. The other
 * spelling is an unknown keyword, which is to be ignored.
 */
export function idKeyword($schema: unknown): 'id' | '$id' {
  return typeof $schema === 'string' && LEGACY_ID.test($schema) ? 'id' : '$id'
}
