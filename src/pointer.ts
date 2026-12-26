import {SCHEMA_HOLDING_KEYWORDS} from './keywords'
import {JSONSchema} from './types/JSONSchema'
import {isPlainObject} from './utils'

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
      const key = decodeSegment(segment)
      return Object.prototype.hasOwnProperty.call(node, key) ? (node as Record<string, unknown>)[key] : undefined
    }, document)
}

/** The key that a segment of a JSON Pointer in a `$ref` stands for */
export function decodeSegment(segment: string): string {
  return safeDecodeURIComponent(segment).replace(/~1/g, '/').replace(/~0/g, '~')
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
  /** The keywords that moved into the `allOf` member at index `to`. The `$ref` is the member at 0 */
  keys: string[]
  to: number
  /** The length of the `allOf` the schema had, if it had one: its members now come one later */
  ownMembers?: number
}

const moves = new WeakMap<object, Move>()

export function markMoved(schema: JSONSchema, move: Move): void {
  moves.set(schema, move)
}

const writtenRefs = new WeakMap<object, string>()

/** The `$ref` as it is in the document, if `followMoves` rewrote it (which it also does in data that only looks like a reference) */
export function writtenRef(node: {$ref: string}): string {
  return writtenRefs.get(node) ?? node.$ref
}

/** A document, and the path or URL the ref-parser knows it by when there may be others */
export interface LoadedDocument {
  root: unknown
  path?: string
}

/**
 * Rewrites every `$ref` whose pointer passes through a schema that `markMoved` was told about: those
 * into the same document when given that document alone, those into another when given all of them
 */
export function followMoves(documents: LoadedDocument[]): void {
  const roots = new Map(documents.map(({root, path}) => [path === undefined ? '' : locationOf(path), root]))
  const seen = new Set<unknown>()
  const refs: Array<{
    node: JSONSchema
    file: string
    pointer: string
    path: string | undefined
    keys: string[]
    holder?: Record<string, unknown>
  }> = []
  let moved = false
  /** @param keys the keys that lead from the root of the document to `node` */
  function collect(node: unknown, path: string | undefined, keys: string[], holder?: Record<string, unknown>): void {
    if (!node || typeof node !== 'object' || seen.has(node)) {
      return
    }
    seen.add(node)
    moved ||= moves.has(node)
    if (!Array.isArray(node) && typeof (node as JSONSchema).$ref === 'string') {
      const [file, pointer] = splitRef((node as JSONSchema).$ref!)
      // (a document's pointers into itself are followed once, before there are others)
      if (pointer.startsWith('/') && (file === '') === (path === undefined)) {
        refs.push({node: node as JSONSchema, file, pointer, path, keys: [...keys], holder})
      }
    }
    for (const key of Object.keys(node)) {
      const child = (node as Record<string, unknown>)[key]
      if (child && typeof child === 'object') {
        keys.push(key)
        collect(child, path, keys, node as Record<string, unknown>)
        keys.pop()
      }
    }
  }
  documents.forEach(({root, path}) => collect(root, path, []))
  if (!moved) {
    return
  }
  for (const {node, file, pointer, path, keys, holder} of refs) {
    const root = roots.get(path === undefined ? file : locationOf(file, path))
    if (root) {
      const {followed, members} = followPointer(root, pointer)
      if (members !== undefined && holder && mayHoldList(keys)) {
        // The `allOf` as a whole, which now has more in it: the members it was written with
        const $refs = Array.from({length: members}, (_, i) => ({$ref: `${file}#${followed}/${i + 1}`}))
        holder[keys[keys.length - 1]] = $refs
      } else if (followed !== pointer) {
        writtenRefs.set(node, writtenRef(node as {$ref: string}))
        node.$ref = `${file}#${followed}`
      }
    }
  }
}

/** Whether a list may be written at the place in a document that `keys` lead to, rather than a schema */
function mayHoldList(keys: string[]): boolean {
  const [holder, key] = [keys[keys.length - 2], keys[keys.length - 1]]
  return isDefinitions(holder) || (LISTS.has(key) && !MAPS.has(holder))
}

const isDefinitions = (key: string | undefined) => key === 'definitions' || key === '$defs'
const LISTS = new Set<string>(SCHEMA_HOLDING_KEYWORDS.filter(([, _]) => /Array$/.test(_)).map(([_]) => _))
const MAPS = new Set<string>(SCHEMA_HOLDING_KEYWORDS.filter(([, _]) => _ === 'schemaMap').map(([_]) => _))

/** `members` is given for a pointer to the whole of an `allOf` that the prenormalizer added to: how many it had */
export function followPointer(root: unknown, pointer: string): {followed: string; members?: number} {
  const path: string[] = []
  let node: any = root
  const step = (segment: string) => {
    path.push(segment)
    node = isPlainObject(node) || Array.isArray(node) ? inDocumentPointerValue(node, `#/${segment}`) : undefined
  }
  const segments = pointer.split('/').slice(1)
  for (let i = 0; i < segments.length; i++) {
    const move = isPlainObject(node) ? moves.get(node) : undefined
    if (move && segments[i] === 'allOf' && move.ownMembers !== undefined) {
      step('allOf')
      if (i === segments.length - 1) {
        return {followed: `/${path.join('/')}`, members: move.ownMembers}
      }
      if (!/^\d+$/.test(segments[i + 1])) {
        continue
      }
      step(String(Number(segments[++i]) + 1))
      continue
    }
    if (move && (segments[i] === 'allOf' || inDocumentPointerValue(node, `#/${segments[i]}`) === undefined)) {
      // Not here any more; or it never was, and the pointer meant to go through the `$ref`
      step('allOf')
      step(String(move.keys.includes(segments[i]) ? move.to : 0))
    }
    step(segments[i])
  }
  return {followed: `/${path.join('/')}`}
}

/** `file.json#/a/b` as `file.json` and `/a/b` */
export function splitRef($ref: string): [file: string, fragment: string] {
  const hash = $ref.indexOf('#')
  return hash < 0 ? [$ref, ''] : [$ref.slice(0, hash), $ref.slice(hash + 1)]
}

/** One spelling for a file or URL, given by a path the ref-parser uses or by a reference from there */
export function locationOf(reference: string, from?: string): string {
  if (from !== undefined && /^[a-z]:[\\/]/i.test(reference)) {
    return locationOf(reference) // a path on Windows, not a URL with the scheme `c:`
  }
  try {
    const {href} = new URL(
      from === undefined ? toUrl(reference) : reference,
      from === undefined ? undefined : toUrl(from),
    )
    // (the ref-parser makes `c:/x` of `C:/x` when it resolves something against it)
    return href.replace(/^(file:\/\/\/)([a-z]:)/, (_, scheme, drive) => scheme + drive.toUpperCase())
  } catch {
    return reference
  }
}

function toUrl(path: string): string {
  return /^[a-z][a-z\d+.-]+:/i.test(path) ? path : `file://${path.replace(/^(?!\/)/, '/')}`
}

/**
 * One spelling per file, whichever way it was addressed: the ref-parser hands parsers an
 * encoded, forward-slashed path (or a URL), the CLI hands us a filesystem path.
 */
export function fileKey(urlOrPath: string): string {
  let key = urlOrPath.replace(/^file:\/\//i, '')
  try {
    key = decodeURI(key).replace(/%23/g, '#').replace(/%3F/gi, '?') // (which `decodeURI` leaves encoded)
  } catch {}
  key = key.replace(/\\/g, '/')
  // Windows: '/C:/x' (from a file URL) and 'c:\x' both become 'C:/x'
  return key.replace(/^\/?([a-zA-Z]):\//, (_, drive: string) => `${drive.toUpperCase()}:/`)
}

/** How deep the ref-parser goes, unless `$refOptions.dereference.maxDepth` says otherwise */
export const DEFAULT_MAX_DEPTH = 500

/** The error for a schema that has no end once every `$ref` is replaced by its target */
export function tooDeep(maxDepth: number, path: string): ReferenceError {
  const levels = path.split('/') // root (`#`) first
  return new ReferenceError(
    `$ref nesting goes deeper than ${maxDepth} levels at ${levels.slice(0, 7).join('/')}${levels.length > 7 ? '/…' : ''} -- ` +
      'either a "$ref" with sibling keywords that leads back to its own parent (a cycle the ref resolver ' +
      'cannot detect), or a schema that really nests this deep: then raise $refOptions.dereference.maxDepth.',
  )
}
