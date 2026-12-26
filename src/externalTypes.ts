import {basename} from 'path'
import {isDeepStrictEqual} from 'util'
import {ExternalName, ExternalOrigin, JSONSchema} from './types/JSONSchema'
import {TYPE_RELEVANT_KEYWORDS} from './keywords'
import type {Options} from '.'
import {rootNameFromFile, typeName} from './names'
import {eachSchema} from './origins'
import {isPlainObject, stripExtension} from './utils'

/*
 * With `declareExternallyReferenced: false`, the types that come from other files are referred to
 * but not declared. Once `$ref`s are replaced by their targets, nothing tells those apart, so each
 * object of the other files is tagged first. The tag is an ordinary key, because the ref-parser
 * merges a `$ref` that has siblings with its target into a new object, and only ordinary keys
 * survive that. Afterwards it becomes a symbol, out of the way of everything that looks at a
 * schema's keys.
 *
 * A type is only left out if the other file has the same one under the same name (see `parser.ts`).
 * When in doubt it is declared: at worst that clashes with an import, which TypeScript points out
 * and which is easily removed, whereas a missing type may exist nowhere.
 */

const TAG = '\0json-schema-to-typescript:external'
/** On a `$ref` in a document being compiled that has a `type` beside it */
const TYPED = '\0json-schema-to-typescript:typed'

type Node = Record<string, unknown>

export class ExternalTags {
  /** By tag: the name of an object's type in its own file, and its `type` there (unless its `$ref` has a say in it) */
  private readonly origins = new Map<string, ExternalOrigin & {type?: unknown}>()

  /** Tags every object in `files`, which were loaded for those being compiled (`own`) */
  tagExternal(files: LoadedFile[], own: LoadedFile[], customName: Options['customName']): void {
    // Types of `own` have a say in the names in a file that refers back to them
    const referredTo = own.filter(({file}) =>
      files.some(_ => holdsRef(_.document, $ref => basename($ref.split('#')[0]) === basename(file))),
    )
    const names = namesInFiles([...files, ...referredTo], customName)
    files.forEach(_ => this.tagDocument(_.document, names))
  }

  private tagDocument(document: unknown, names: Map<Node, ExternalOrigin>): void {
    eachObject(document, node => {
      const isRef = typeof node.$ref === 'string'
      // A `$ref` takes over the tag of its target, unless its siblings make a type of their own. (And a
      // lone one has to stay alone, or the ref-parser takes the tag for a sibling.)
      if (!isRef || makesOwnType(node) || node.type !== undefined) {
        const tag = String(this.origins.size)
        this.origins.set(tag, {...names.get(node)!, ...(isRef ? {} : {type: node.type})})
        node[TAG] = tag
      }
    })
  }

  /**
   * In a document being compiled, marks each `$ref` whose siblings make a type of their own out of
   * the target, and all that is written in those siblings. A `type` beside it only does if it isn't
   * the target's (`{type: 'object', $ref: 'person.json'}`), which `settle` can tell.
   */
  markOwn(document: unknown): void {
    eachObject(document, node => {
      if (typeof node.$ref === 'string' && makesOwnType(node)) {
        eachObject(node, _ => {
          if (typeof _.$ref !== 'string' || Object.keys(_).length > 1) {
            _[TAG] = ''
          }
        })
      } else if (typeof node.$ref === 'string' && node.type !== undefined) {
        node[TYPED] = true
      }
    })
  }

  /** Turns the tags in the dereferenced schema into `ExternalName`s */
  settle(schema: unknown): void {
    eachObject(schema, node => {
      const origin = this.origins.get(node[TAG] as string)
      const isTyped = node[TYPED] === true
      delete node[TAG]
      delete node[TYPED]
      if (origin && ('type' in origin ? isDeepStrictEqual(origin.type, node.type) : !isTyped)) {
        Object.defineProperty(node, ExternalName, {
          configurable: true,
          enumerable: false,
          value: {name: origin.name, definitionKey: origin.definitionKey, isContested: origin.isContested},
          writable: false,
        })
      }
    })
  }
}

/** Whether the siblings of a `$ref` make another type of its target, or name it; a `type` may just repeat the target's */
function makesOwnType(node: Node): boolean {
  return Object.keys(node).some(_ => _ === 'title' || (_ !== 'type' && TYPE_RELEVANT_KEYWORDS.has(_)))
}

export interface LoadedFile {
  document: unknown
  file: string
}

/** What compiling each file on its own calls the type of each object in it */
function namesInFiles(files: LoadedFile[], customName: Options['customName']): Map<Node, ExternalOrigin> {
  const names = new Map<Node, ExternalOrigin>()
  /** The schemas that ask for each name, by file */
  const claims = new Map<string, Map<unknown, Node[]>>()
  for (const {document, file} of files) {
    const keys = new Set<string>()
    const unionMembers = new Set<Node>()
    eachObject(document, (node, path) => {
      const wish = wishInFile(node, path, file)
      names.set(node, wish)
      if (wish.definitionKey !== undefined) {
        keys.add(typeName(wish.definitionKey))
      }
      if (/^(any|one)Of$/.test(path[path.length - 2])) {
        unionMembers.add(node)
      }
    })
    eachSchema(document, (schema, _within, holder) => {
      const node = schema as Node
      const {definitionKey, name: wish} = names.get(node)!
      const isRef = typeof node.$ref === 'string' && !makesOwnType(node)
      let custom: string | undefined
      try {
        custom = customName?.(schema, definitionKey)
      } catch {
        // It may not expect that there are still `$ref`s in here
        names.get(node)!.isContested = true
      }
      const name = isRef ? '' : typeName(custom || wish)
      const isDefinition = holder?.isDefinition || schema === document
      if (!isDefinition && (keys.has(name) || !(unionMembers.has(node) || isLong(node)))) {
        // Its title may be no more than a comment, and a definition's key is not for others
        names.get(node)!.isContested = true
      }
      if (name) {
        const byFile = claims.get(name) ?? new Map<unknown, Node[]>()
        claims.set(name, byFile.set(document, [...(byFile.get(document) ?? []), node]))
      }
    })
  }
  // If different types ask for one name, the file's root has it, else the definition with that key, unless only the others are in use. Who else is to
  // have it, if anyone, may turn on what the file refers to (see ./names)
  const referrers = new Set(files.map(_ => _.document).filter(_ => holdsRef(_, $ref => !$ref.startsWith('#'))))
  claims.forEach((byFile, name) =>
    byFile.forEach((nodes, document) => {
      const byKey = nodes.filter(_ => typeName(names.get(_)!.definitionKey) === name)
      const isUsed = (node: Node) => {
        const {definitionKey} = names.get(node)!
        return definitionKey === undefined || holdsRef(document, $ref => $ref.endsWith(`/${definitionKey}`))
      }
      const hasDefinition = nodes.length === 1 || byKey.some(isUsed) || !nodes.some(isUsed)
      const holders = nodes.includes(document as Node) ? [document as Node] : hasDefinition ? byKey : []
      const rivals = holders.length ? holders : referrers.has(document) ? [...byFile.values()].flat() : nodes
      const type = withoutAnnotations(rivals[0])
      // (a `$ref` in another file may lead elsewhere, even if it reads the same)
      const [first] = [...byFile.values()].filter(_ => _.includes(rivals[0]))
      const isHolder = (node: Node) =>
        node === rivals[0] ||
        (isDeepStrictEqual(withoutAnnotations(node), type) && (first.includes(node) || !holdsRef(node, () => true)))
      const isKnown = rivals.every(isHolder)
      nodes.filter(_ => !isKnown || !isHolder(_)).forEach(_ => (names.get(_)!.isContested = true))
    }),
  )
  return names
}

/** Whether there is a `$ref` in `value` that is `like` that */
function holdsRef(value: unknown, like: ($ref: string) => boolean): boolean {
  let isFound = false
  eachObject(value, ({$ref}) => (isFound ||= typeof $ref === 'string' && like($ref)))
  return isFound
}

function withoutAnnotations({description, deprecated, ...rest}: Node): Node {
  return rest
}

/** Whether its type surely takes more than a word or two to write, so that its title is its name (see `isPlain` in ./names).
 * That of a member of a union is one anyway. */
function isLong(schema: unknown, depth = 0): boolean {
  if (!isPlainObject(schema) || depth > 9) {
    return false
  }
  const {enum: values, tsType, type} = schema as Node
  if (tsType !== undefined) {
    return false
  }
  return (
    type === 'object' ||
    ['properties', 'patternProperties', 'additionalProperties', 'extends', 'allOf', 'tsEnumNames'].some(
      _ => _ in (schema as Node),
    ) ||
    (Array.isArray(values) && values.length > 1) ||
    ['items', 'anyOf', 'oneOf'].some(_ => [(schema as Node)[_]].flat().some(member => isLong(member, depth + 1)))
  )
}

/** The name that the type of `node`, which is at `path` in `file`, asks for when that is compiled on its own; empty if none */
function wishInFile(node: Node, path: string[], file: string): ExternalOrigin {
  const [container, key] = path.slice(-2)
  const definitionKey = path.length === 2 && (container === 'definitions' || container === '$defs') ? key : undefined
  const {title, $id, id} = node as JSONSchema
  const written = [title, $id, id].find(_ => typeName(_)) as string | undefined
  if (written !== undefined) {
    return {name: written, definitionKey}
  }
  if (path.length === 0) {
    return {name: rootNameFromFile(stripExtension(file))}
  }
  // (a TypeScript enum is also named after its property)
  const isNamed = definitionKey !== undefined || (container === 'properties' && 'tsEnumNames' in node)
  return {name: isNamed ? key : '', definitionKey}
}

/** Calls `visit` once with each object in `document`, and the keys that first led to it */
function eachObject(document: unknown, visit: (node: Node, path: string[]) => void): void {
  const seen = new Set<unknown>()
  const path: string[] = []
  function go(value: unknown): void {
    if (typeof value !== 'object' || value === null || seen.has(value)) {
      return
    }
    seen.add(value)
    const entries = Object.entries(value)
    if (isPlainObject(value)) {
      visit(value as Node, path)
    }
    for (const [key, child] of entries) {
      path.push(key)
      go(child)
      path.pop()
    }
  }
  go(document)
}
