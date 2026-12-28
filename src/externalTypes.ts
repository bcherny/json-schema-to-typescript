import {ExternalOrigin, JSONSchemaOrigin} from './types/JSONSchema'
import {TYPE_RELEVANT_KEYWORDS} from './keywords'
import {isDeepEqual} from './objects'
import {decodeSegment, inDocumentPointerValue} from './pointer'
import type {PointerOf} from './references'
import {AST, ASTWithStandaloneName} from './types/AST'
import {isPlainObject} from './utils'

/*
 * With `declareExternallyReferenced: false`, the types that come from other files are referred to
 * but not declared. Once `$ref`s are replaced by their targets, nothing tells those apart, so each
 * object of the other files is tagged first. The tag is an ordinary key, because `inlineReferences`
 * merges a `$ref` that has siblings with its target into a new object, and only ordinary keys
 * survive that. Afterwards it becomes a symbol, out of the way of everything that looks at a
 * schema's keys.
 *
 * A type is only left out if the other file declares it under the same name, which `findExternalNames`
 * finds out by compiling that file too. When in doubt it is declared: at worst that clashes with an import,
 * which TypeScript points out and which is easily removed, whereas a missing type may exist nowhere.
 */

const TAG = '\0json-schema-to-typescript:external'
/**
 * On a `$ref` with a `type` or more beside it, which get merged with the target: its own tag. (`TAG` is the target's,
 * unless what is beside it makes a type of its own.) Empty in a document being compiled.
 */
const REF = '\0json-schema-to-typescript:ref'

type Node = Record<string, unknown>

export class ExternalTags {
  /**
   * By tag: where an object is from, and its `type` there (unless its `$ref` has a say in it). For a `$ref`,
   * whether it is a `mereCopy` of its target if they have the same `type`.
   */
  private readonly origins = new Map<string, {origin: JSONSchemaOrigin; type?: unknown; mereCopy?: boolean}>()

  /** By file and pointer, because a file is loaded twice if it is referred to in two ways */
  private readonly names = new Map<string, Set<string>>()

  /** @param pointerOf where an object was in its document, before anything moved */
  constructor(private readonly pointerOf: PointerOf) {}

  /** Tags every object in `document`, a file that was loaded for those being compiled */
  tagExternal(document: unknown, file: string): void {
    eachObject(document, (node, path) => {
      const isRef = typeof node.$ref === 'string'
      // A `$ref` takes over the tag of its target, unless its siblings make a type of their own. (A lone
      // one stays alone.)
      const isOwn = !isRef || makesOwnType(node)
      if (isOwn || node.type !== undefined) {
        const tag = String(this.origins.size)
        const pointer = JSON.stringify(this.pointerOf(node) ?? path)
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
      if (typeof node.$ref !== 'string') {
        return
      }
      const isOwn = makesOwnType(node)
      // (what definitions it has beside it are its own in any case)
      eachObject(isOwn ? node : [node.definitions, node.$defs], _ => {
        if (typeof _.$ref !== 'string' || (isOwn && Object.keys(_).length > 1)) {
          _[TAG] = ''
        }
      })
      if (isOwn || node.type !== undefined) {
        node[REF] = ''
      }
    })
  }

  /** Turns the tags in the dereferenced schema into `ExternalOrigin`s, with `names` left to fill in */
  settle(schema: unknown): void {
    eachObject(schema, node => {
      const target = this.origins.get(node[TAG] as string)
      const ref = this.origins.get(node[REF] as string)
      const isCopy = target && 'type' in target && isDeepEqual(target.type, node.type)
      if (ref?.mereCopy && isCopy) {
        ref.origin.copyOf = target.origin
      }
      const tagged = ref ?? (isCopy || !(REF in node) ? target : undefined)
      if (tagged) {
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

/**
 * An entry of a `JSONSchemaOrigin`'s `names`. With the kind of type, because one schema can give two named types, as
 * `Contact = Contact1 & {…}` for `properties` next to an `anyOf`.
 */
export function nameEntry({standaloneName, type}: ASTWithStandaloneName): string {
  return `${standaloneName}|${type}`
}

/** Where each type that `ast` stands for is from: undefined for one of the document being compiled */
export function originsOf({externalOrigin, mergedOrigins}: AST): (JSONSchemaOrigin | undefined)[] {
  return mergedOrigins ?? [externalOrigin]
}

/** Whether `ast` is from other files alone, and one declares it under the name that it got here */
export function isDeclaredInOrigin(ast: ASTWithStandaloneName): boolean {
  const origins = originsOf(ast)
  return origins.every(_ => _ !== undefined) && origins.some(_ => isDeclared(ast, _!.names))
}

function isDeclared(ast: ASTWithStandaloneName, names: ReadonlySet<string>): boolean {
  // (where a schema is one type, it can still be of another kind here: what an `if` gives depends on where it is used)
  const [only, ...others] = names
  return names.has(nameEntry(ast)) || (!others.length && only?.split('|')[0] === ast.standaloneName)
}

/** If a file's root is just a `$ref` to one of its own definitions: the `pointer`s of that one and of those it leads to */
export function rootTargetPointers(document: unknown): string[] {
  const pointers: string[] = []
  const seen = new Set<unknown>()
  let node = document
  while (isPlainObject(node) && !seen.has(node)) {
    seen.add(node)
    const {$ref, type} = node as Node
    const target = typeof $ref === 'string' && $ref.startsWith('#/') && inDocumentPointerValue(document, $ref)
    if (
      !isPlainObject(target) ||
      // (a name for the root is only that)
      !isMereCopy(node === document ? withoutName(node as Node) : (node as Node)) ||
      (type !== undefined && !isDeepEqual(type, (target as Node).type))
    ) {
      break
    }
    node = target
    pointers.push(JSON.stringify(($ref as string).slice(2).split('/').map(decodeSegment)))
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
