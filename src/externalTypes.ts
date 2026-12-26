import {isDeepStrictEqual} from 'util'
import {ExternalOrigin, JSONSchemaOrigin} from './types/JSONSchema'
import {REF, REFERENCE, TAG, TYPE_RELEVANT_KEYWORDS} from './keywords'
import {decodeSegment, followPointer, inDocumentPointerValue} from './pointer'
import {prenormalizeDocument} from './prenormalizer'
import {ASTWithStandaloneName} from './types/AST'
import {cloneDeepPlain, isPlainObject} from './utils'

/*
 * With `declareExternallyReferenced: false`, the types that come from other files are referred to
 * but not declared. Once `$ref`s are replaced by their targets, nothing tells those apart, so each
 * object of the other files is tagged first. The tag is an ordinary key, because the ref-parser
 * merges a `$ref` that has siblings with its target into a new object, and only ordinary keys
 * survive that. Afterwards it becomes a symbol, out of the way of everything that looks at a
 * schema's keys.
 *
 * A type is only left out if the other file declares it under the same name, which `findExternalNames`
 * finds out by compiling that file too. When in doubt it is declared: at worst that clashes with an import,
 * which TypeScript points out and which is easily removed, whereas a missing type may exist nowhere.
 */

type Node = Record<string, unknown>

export class ExternalTags {
  /**
   * By tag: where an object is from, and its `type` there (unless its `$ref` has a say in it). For a `$ref`,
   * whether it is a `mereCopy` of its target if they have the same `type`.
   */
  private readonly origins = new Map<string, {origin: JSONSchemaOrigin; type?: unknown; mereCopy?: boolean}>()

  /** By file and pointer, because a file is loaded twice if it is referred to in two ways */
  private readonly names = new Map<string, Set<string>>()

  /** Tags every object in `document`, a file that was loaded for those being compiled */
  tagExternal(document: unknown, file: string): void {
    eachObject(document, (node, path) => {
      const isRef = isReference(node)
      // A `$ref` takes over the tag of its target, unless its siblings make a type of their own. (And a
      // lone one has to stay alone, or the ref-parser takes the tag for a sibling.)
      const isOwn = !isRef || makesOwnType(node)
      if (isOwn || node.type !== undefined) {
        const tag = String(this.origins.size)
        const pointer = JSON.stringify(path)
        const names = this.names.get(file + pointer) ?? new Set<string>()
        this.names.set(file + pointer, names)
        const origin = {file, pointer, names}
        this.origins.set(tag, {origin, ...(isRef ? {mereCopy: isMereCopy(node)} : {type: node.type})})
        if (isOwn) {
          node[TAG] = tag
        }
        if (isRef) {
          node[REF] = tag
        }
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
      if (!isReference(node)) {
        return
      }
      const isOwn = makesOwnType(node)
      // (what definitions it has beside it are its own in any case)
      eachObject(isOwn ? node : [node.definitions, node.$defs], _ => {
        if (!isReference(_) || (isOwn && Object.keys(_).length > 1)) {
          _[TAG] = ''
        }
      })
      if (isOwn || node.type !== undefined) {
        node[REF] = ''
      }
    })
  }

  /**
   * Turns the tags in the dereferenced schema into `ExternalOrigin`s, with `names` left to fill in
   * @param rebound what holds a `$dynamicRef` that leads elsewhere than in its own file: a type with it in
   * it is not the one the other file has
   */
  settle(schema: unknown, rebound: ReadonlySet<unknown> = new Set()): void {
    const isRebound = leadingTo(schema, rebound)
    eachObject(schema, node => {
      const target = this.origins.get(node[TAG] as string)
      const ref = this.origins.get(node[REF] as string)
      const isCopy = target && 'type' in target && isDeepStrictEqual(target.type, node.type)
      if (ref?.mereCopy && isCopy) {
        ref.origin.copyOf = target.origin
      }
      const tagged = ref ?? (isCopy || !(REF in node) ? target : undefined)
      if (tagged && !isRebound(node)) {
        Object.defineProperty(node, ExternalOrigin, {
          configurable: true,
          enumerable: false,
          value: tagged.origin,
          writable: false,
        })
      }
    })
  }

  /** Takes the tags off again. (Of all documents, because a `resolve` plugin can return the caller's own objects) */
  static remove(documents: unknown[]): void {
    eachObject(documents, node => {
      delete node[TAG]
      delete node[REF]
    })
  }
}

/** Whether it is a `$ref`, also one that isn't for the ref-parser to resolve */
function isReference(node: Node): boolean {
  return typeof node.$ref === 'string' || REFERENCE in node
}

/**
 * An entry of a `JSONSchemaOrigin`'s `names`. With the kind of type, because one schema can give two named types, as
 * `Contact = Contact1 & {…}` for `properties` next to an `anyOf`.
 */
export function nameEntry({standaloneName, type}: ASTWithStandaloneName): string {
  return `${standaloneName}|${type}`
}

/** If a file's root is just a `$ref` to one of its own definitions: the `pointer`s of that one and of those it leads to */
export function rootTargetPointers(document: unknown): string[] {
  const pointers: string[] = []
  const seen = new Set<unknown>()
  let node = document
  let prenormalized: unknown
  while (isPlainObject(node) && !seen.has(node)) {
    seen.add(node)
    const {$ref, type} = node as Node
    const target = typeof $ref === 'string' && $ref.startsWith('#/') && inDocumentPointerValue(document, $ref)
    if (
      !isPlainObject(target) ||
      // (a name for the root is only that)
      !isMereCopy(node === document ? withoutName(node as Node) : (node as Node)) ||
      (type !== undefined && !isDeepStrictEqual(type, (target as Node).type))
    ) {
      break
    }
    node = target
    // (where the prenormalizer leaves it, which is when it gets its tag)
    prenormalized ??= prenormalizeDocument(cloneDeepPlain(document))
    const {followed} = followPointer(prenormalized, ($ref as string).slice(1))
    pointers.push(JSON.stringify(followed.slice(1).split('/').map(decodeSegment)))
  }
  return pointers
}

function withoutName({$id, id, title, ...node}: Node): Node {
  return node
}

/** Whether the siblings of a `$ref` can't change the type at all, if a `type` among them is the target's */
function isMereCopy(node: Node): boolean {
  return !makesOwnType(node) && !Object.keys(node).some(_ => MAY_CHANGE_TARGET.has(_))
}

/** (`readOnly` with the `readonlyKeyword` option; the others where the target has `unevaluatedProperties`) */
const MAY_CHANGE_TARGET = new Set(
  'nullable readOnly if then else not dependencies dependentSchemas $dynamicRef $recursiveRef'.split(' '),
)

/** Whether the siblings of a `$ref` make another type of its target, or name it; a `type` may just repeat the target's */
function makesOwnType(node: Node): boolean {
  return Object.keys(node).some(_ => _ === 'title' || (_ !== 'type' && TYPE_RELEVANT_KEYWORDS.has(_)))
}

/** Calls `visit` once with each object in `document`, and the keys that first led to it */
function eachObject(document: unknown, visit: (node: Node, path: string[]) => void): void {
  eachNode(document, (node, path) => {
    if (isPlainObject(node)) {
      visit(node, path)
    }
  })
}

/** The same for arrays too */
function eachNode(document: unknown, visit: (node: Node, path: string[]) => void): void {
  const seen = new Set<unknown>()
  const path: string[] = []
  function go(value: unknown): void {
    if (typeof value !== 'object' || value === null || seen.has(value)) {
      return
    }
    seen.add(value)
    const entries = Object.entries(value)
    visit(value as Node, path)
    for (const [key, child] of entries) {
      path.push(key)
      go(child)
      path.pop()
    }
  }
  go(document)
}

/** Tells which objects in `document` lead to one of `targets` */
function leadingTo(document: unknown, targets: ReadonlySet<unknown>): (node: unknown) => boolean {
  const leading = new Set<unknown>()
  if (targets.size) {
    const holders = new Map<unknown, unknown[]>()
    eachNode(document, node => {
      for (const child of Object.values(node)) {
        holders.set(child, [...(holders.get(child) ?? []), node])
      }
    })
    const queue = [...targets]
    for (const node of queue) {
      if (!leading.has(node)) {
        leading.add(node)
        queue.push(...(holders.get(node) ?? []))
      }
    }
  }
  return node => leading.has(node)
}
