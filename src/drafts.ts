import {JSON_DATA_KEYWORDS, SCHEMA_HOLDING_KEYWORDS} from './keywords'
import {JSONSchema} from './types/JSONSchema'
import {isPlainObject} from './utils'

/**
 * What depends on the JSON Schema draft that a schema is written for, going by its `$schema`. Most
 * keywords mean the same in every draft that has them, so they need nothing here.
 */

/** Drafts up to 5 spell `$id` without the `$`: https://json-schema.org/draft-04/json-schema-core#rfc.section.7.2 */
const LEGACY_ID = /^https?:\/\/json-schema\.org\/draft-0[0-5]\//

/** Whether a schema has two names. In each draft one of the two is no keyword, and to be ignored */
export function hasBothIds({id, $id}: JSONSchema): boolean {
  return typeof id === 'string' && typeof $id === 'string' && id !== $id
}

/**
 * Where a schema has both `id` and `$id`, removes the one that isn't a keyword in its draft: that of the
 * closest `$schema`, or the latest draft without one. For a document as it was read, since a `$ref` can put
 * schemas of different drafts together.
 */
export function removeUnusedIds(document: unknown): void {
  const seen = new Set<unknown>()
  const pending: Array<{node: unknown; $schema?: string; isMap?: boolean}> = [{node: document}]
  while (pending.length) {
    const {node, $schema: outer$schema, isMap} = pending.pop()!
    if (seen.has(node) || !(isPlainObject(node) || Array.isArray(node))) {
      continue
    }
    seen.add(node)
    const schema = node as JSONSchema
    const isSchema = !isMap && !Array.isArray(node)
    const $schema = isSchema && typeof schema.$schema === 'string' ? schema.$schema : outer$schema
    if (isSchema && hasBothIds(schema)) {
      delete schema[$schema !== undefined && LEGACY_ID.test($schema) ? '$id' : 'id']
    }
    for (const key of Object.keys(node as object)) {
      if (!(isSchema && JSON_DATA_KEYWORDS.has(key))) {
        pending.push({node: schema[key], $schema, isMap: isSchema && SCHEMA_MAPS.has(key)})
      }
    }
  }
}

const SCHEMA_MAPS = new Set<string>(
  [...SCHEMA_HOLDING_KEYWORDS].filter(([, holds]) => holds === 'schemaMap').map(([_]) => _),
)
