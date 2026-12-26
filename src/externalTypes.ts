import {ExternalName, JSONSchema} from './types/JSONSchema'
import {TYPE_RELEVANT_KEYWORDS} from './keywords'
import {isPlainObject, rootNameFromFile} from './utils'

/*
 * With `declareExternallyReferenced: false`, the types that come from other files are referred to
 * but not declared. Once `$ref`s are replaced by their targets, nothing tells those apart, so each
 * object of the other files is tagged first (`tagExternalSchemas`). The tag is an ordinary key,
 * because the ref-parser merges a `$ref` that has siblings with its target into a new object, and
 * only ordinary keys survive that. Afterwards it becomes a symbol (`settleExternalTags`), out of
 * the way of everything that looks at a schema's keys.
 */

const TAG = '\0json-schema-to-typescript:externalName'

/** On a `$ref` with siblings: what it merges into is a type of the file being compiled */
const OWN = false

type Node = Record<string, unknown>

/** Tags every object in `document`, a file that was loaded for the one being compiled */
export function tagExternalSchemas(document: unknown, file: string): void {
  eachObject(document, (node, key) => {
    // (a lone `$ref` has to stay alone, or the ref-parser takes the tag for a sibling)
    if (typeof node.$ref !== 'string' || Object.keys(node).length > 1) {
      node[TAG] = key ?? rootNameFromFile(file)
    }
  })
}

/**
 * Tags the `$ref`s in the document being compiled whose siblings make a type of their own out of
 * the target: this file is the only one to have it. A `type` hardly ever does (`{type: 'object',
 * $ref: 'person.json'}`), and annotations never do.
 */
export function tagOwnVariants(document: JSONSchema): void {
  eachObject(document, node => {
    if (
      typeof node.$ref === 'string' &&
      Object.keys(node).some(_ => _ === 'title' || (_ !== 'type' && TYPE_RELEVANT_KEYWORDS.has(_)))
    ) {
      node[TAG] = OWN
    }
  })
}

export function settleExternalTags(schema: unknown): void {
  eachObject(schema, node => {
    const name = node[TAG]
    delete node[TAG]
    if (typeof name === 'string') {
      Object.defineProperty(node, ExternalName, {enumerable: false, value: name, writable: false})
    }
  })
}

/** Calls `visit` once with each object in `document`, and the key it was first met under (none for the document itself) */
function eachObject(document: unknown, visit: (node: Node, key?: string) => void): void {
  const seen = new Set<unknown>()
  function go(value: unknown, key?: string): void {
    if (typeof value !== 'object' || value === null || seen.has(value)) {
      return
    }
    seen.add(value)
    const entries = Object.entries(value)
    if (isPlainObject(value)) {
      visit(value as Node, key)
    }
    entries.forEach(([key, child]) => go(child, key))
  }
  go(document)
}
