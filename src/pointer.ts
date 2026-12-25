import {isPlainObject} from 'lodash'
import {SCHEMA_HOLDING_KEYWORDS} from './keywords'
import {JSONSchema} from './types/JSONSchema'

/**
 * The value a `#/...` pointer leads to in `document`: what `resolveRootRef` merges into the root
 * when it is a schema, and what `dereference` judges when it is not. Walks plain objects and
 * arrays by their own keys only -- otherwise a segment like `__proto__` would resolve via the
 * prototype chain instead of failing. Undefined where the pointer leads nowhere.
 */
export function inDocumentPointerValue(document: unknown, pointer: string): unknown {
  return pointer
    .slice(2)
    .split('/')
    .reduce<unknown>((node, segment) => {
      if (!isPlainObject(node) && !Array.isArray(node)) {
        return undefined
      }
      const key = safeDecodeURIComponent(segment.replace(/~1/g, '/').replace(/~0/g, '~'))
      return Object.prototype.hasOwnProperty.call(node, key) ? (node as Record<string, unknown>)[key] : undefined
    }, document)
}

// A JSON Pointer segment isn't guaranteed to be a valid percent-encoding (it may
// contain a literal, unescaped `%`), so fall back to the raw segment rather than
// letting decodeURIComponent throw.
function safeDecodeURIComponent(segment: string): string {
  try {
    return decodeURIComponent(segment)
  } catch {
    return segment
  }
}

/*
 * The prenormalizer moves a `$ref`, and what sits beside it, into an `allOf`. A JSON Pointer elsewhere
 * that led to or through one of those (`#/definitions/Dog/properties/name`, where `Dog` is `{$ref,
 * properties}`) would no longer find it, so each such schema notes what went where, and pointers are
 * rewritten to match.
 */

interface Move {
  /** The keywords that moved, and the index of the `allOf` member that each is in now */
  moved: Map<string, number>
  /** The index of the member that the `$ref` became, where that isn't 0: it was put behind the others */
  ref?: number
  /** The length of the `allOf` the schema had, if it had one: its members come one later if the `$ref` is at 0 */
  ownMembers?: number
}

const moves = new WeakMap<object, Move>()

export function markMoved(schema: JSONSchema, move: Move): void {
  const earlier = moves.get(schema)
  if (earlier) {
    const shift = move.ref === undefined ? 1 : 0
    const moved = new Map([...[...earlier.moved].map(([key, to]) => [key, to + shift] as const), ...move.moved])
    moves.set(schema, {...move, moved, ownMembers: earlier.ownMembers})
  } else {
    moves.set(schema, move)
  }
}

/** A document, and the path or URL the ref-parser knows it by when there may be others */
export interface LoadedDocument {
  root: unknown
  path?: string
}

/**
 * Rewrites every `$ref` whose pointer passes through a schema that `markMoved` was told about: those
 * into the same document when given that document alone, those into another when given all of them (and
 * then what was moved is history: a schema can be marked anew)
 * @param within whether those into the same document have to be rewritten once more
 */
export function followMoves(documents: LoadedDocument[], within = false): void {
  const roots = new Map(documents.map(({root, path}) => [path === undefined ? '' : locationOf(path), root]))
  const seen = new Set<unknown>()
  const refs: Array<{node: JSONSchema; path: string | undefined; keys: string[]; holder?: Record<string, unknown>}> = []
  let moved = false
  /** @param keys the keys that lead from the root of the document to `node` */
  function collect(node: unknown, path: string | undefined, keys: string[], holder?: Record<string, unknown>): void {
    if (!node || typeof node !== 'object' || seen.has(node)) {
      return
    }
    seen.add(node)
    moved ||= moves.has(node)
    if (!Array.isArray(node) && typeof (node as JSONSchema).$ref === 'string') {
      refs.push({node: node as JSONSchema, path, keys: [...keys], holder})
    }
    for (const key of Object.keys(node)) {
      keys.push(key)
      collect((node as Record<string, unknown>)[key], path, keys, node as Record<string, unknown>)
      keys.pop()
    }
  }
  documents.forEach(({root, path}) => collect(root, path, []))
  if (!moved) {
    return
  }
  for (const {node, path, keys, holder} of refs) {
    const [file, pointer] = splitRef(node.$ref!)
    if (!pointer.startsWith('/') || ((file === '') !== (path === undefined) && !within)) {
      continue // (a document's pointers into itself were followed before there were others)
    }
    const root = roots.get(path === undefined ? file : locationOf(file || path, file ? path : undefined))
    if (root) {
      const {followed, members, first = 0} = followPointer(root, pointer)
      if (members !== undefined && holder && mayHoldList(keys)) {
        // The `allOf` as a whole, which now has more in it: the members it was written with
        const $refs = Array.from({length: members}, (_, i) => ({$ref: `${file}#${followed}/${i + first}`}))
        holder[keys[keys.length - 1]] = $refs
      } else if (followed !== pointer) {
        node.$ref = `${file}#${followed}`
      }
    }
  }
  if (documents.some(_ => _.path !== undefined)) {
    seen.forEach(_ => moves.delete(_ as object))
  }
}

/** Where a pointer into `root` leads after what has moved so far */
export function currentPointer(root: unknown, pointer: string): string {
  return pointer && followPointer(root, pointer).followed
}

/** Whether a list may be written at the place in a document that `keys` lead to, rather than a schema */
function mayHoldList(keys: string[]): boolean {
  const [holder, key] = [keys[keys.length - 2], keys[keys.length - 1]]
  return isDefinitions(holder) || (LISTS.has(key) && !MAPS.has(holder))
}

const isDefinitions = (key: string | undefined) => key === 'definitions' || key === '$defs'
const LISTS = new Set<string>(SCHEMA_HOLDING_KEYWORDS.filter(([, _]) => /Array$/.test(_)).map(([_]) => _))
const MAPS = new Set<string>(SCHEMA_HOLDING_KEYWORDS.filter(([, _]) => _ === 'schemaMap').map(([_]) => _))

/**
 * `members` is given for a pointer to the whole of an `allOf` that a `$ref` was added to: how many it had,
 * the first of them now at index `first`
 */
function followPointer(root: unknown, pointer: string): {followed: string; members?: number; first?: number} {
  const path: string[] = []
  let node: any = root
  const step = (segment: string) => {
    path.push(segment)
    node = isPlainObject(node) || Array.isArray(node) ? inDocumentPointerValue(node, `#/${segment}`) : undefined
  }
  const segments = pointer.split('/').slice(1)
  for (let i = 0; i < segments.length; i++) {
    let move = isPlainObject(node) ? moves.get(node) : undefined
    // Not here any more; or it never was, and the pointer meant to go through the `$ref`. What it
    // moved into may have been taken apart in turn
    while (
      move &&
      (segments[i] === 'allOf'
        ? move.ownMembers === undefined
        : inDocumentPointerValue(node, `#/${segments[i]}`) === undefined)
    ) {
      step('allOf')
      step(String(move.moved.get(segments[i]) ?? move.ref ?? 0))
      move = isPlainObject(node) ? moves.get(node) : undefined
    }
    if (move && segments[i] === 'allOf' && move.ownMembers !== undefined) {
      const first = move.ref === undefined ? 1 : 0
      step('allOf')
      if (i === segments.length - 1) {
        return {followed: `/${path.join('/')}`, members: move.ownMembers, first}
      }
      if (!/^\d+$/.test(segments[i + 1])) {
        continue
      }
      step(String(Number(segments[++i]) + first))
      continue
    }
    step(segments[i])
  }
  return {followed: `/${path.join('/')}`}
}

/**
 * The ref-parser decodes a pointer twice, which changes a key that has something like `%20` in it once
 * decoded, or a character that URLs drop (`patternProperties/^%5Cd+$`, for `^\\d+$`). Encodes any such
 * pointer once more, if it leads somewhere as it is.
 * @returns the pointers as they were, by what they became
 */
export function encodeTwice(documents: Array<{root: unknown; path: string}>): Map<string, string> {
  const roots = new Map(documents.map(({root, path}) => [locationOf(path), root]))
  const encoded = new Map<string, string>()
  const seen = new Set<unknown>()
  function visit(node: unknown, path: string): void {
    if (!node || typeof node !== 'object' || seen.has(node)) {
      return
    }
    seen.add(node)
    const {$ref} = node as JSONSchema
    if (typeof $ref === 'string' && $ref.includes('%')) {
      const [file, pointer] = splitRef($ref)
      if (
        pointer.startsWith('/') &&
        /[\\\t\n\r]|%[\da-f]{2}/i.test(safeDecodeURIComponent(pointer)) &&
        inDocumentPointerValue(roots.get(locationOf(file || path, file ? path : undefined)), `#${pointer}`) !==
          undefined
      ) {
        const twice = `${file}#${pointer.replace(/%/g, '%25')}`
        encoded.set(twice, $ref)
        ;(node as JSONSchema).$ref = twice
      }
    }
    Object.values(node).forEach(_ => visit(_, path))
  }
  documents.forEach(({root, path}) => visit(root, path))
  return encoded
}

/** `file.json#/a/b` as `file.json` and `/a/b` */
export function splitRef($ref: string): [file: string, fragment: string] {
  const hash = $ref.indexOf('#')
  return hash < 0 ? [$ref, ''] : [$ref.slice(0, hash), $ref.slice(hash + 1)]
}

/** One spelling for a file or URL, given by a path the ref-parser uses or by a reference from there */
export function locationOf(reference: string, from?: string): string {
  try {
    return new URL(from === undefined ? toUrl(reference) : reference, from === undefined ? undefined : toUrl(from)).href
  } catch {
    return reference
  }
}

function toUrl(path: string): string {
  return /^[a-z][a-z\d+.-]+:/i.test(path) ? path : `file://${path.replace(/^(?!\/)/, '/')}`
}
