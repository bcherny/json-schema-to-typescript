import {isPlainObject} from 'lodash'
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
  /** The keywords that moved into the `allOf` member at index `to`. The `$ref` is the member at 0 */
  keys: string[]
  to: number
  /** Whether the schema had an `allOf` already, whose members now come one later */
  hadMembers: boolean
}

const moves = new WeakMap<object, Move>()

export function markMoved(schema: JSONSchema, move: Move): void {
  moves.set(schema, move)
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
  const refs: Array<{node: JSONSchema; path: string | undefined}> = []
  let moved = false
  function collect(node: unknown, path: string | undefined): void {
    if (!node || typeof node !== 'object' || seen.has(node)) {
      return
    }
    seen.add(node)
    moved ||= moves.has(node)
    if (!Array.isArray(node) && typeof (node as JSONSchema).$ref === 'string') {
      refs.push({node: node as JSONSchema, path})
    }
    Object.values(node).forEach(_ => collect(_, path))
  }
  documents.forEach(({root, path}) => collect(root, path))
  if (!moved) {
    return
  }
  for (const {node, path} of refs) {
    const [file, pointer] = splitRef(node.$ref!)
    if (!pointer.startsWith('/') || (file === '') !== (path === undefined)) {
      continue // (a document's pointers into itself are followed once, before there are others)
    }
    const root = roots.get(path === undefined ? file : locationOf(file, path))
    if (root) {
      const followed = followPointer(root, pointer)
      if (followed !== pointer) {
        node.$ref = `${file}#${followed}`
      }
    }
  }
}

function followPointer(root: unknown, pointer: string): string {
  const path: string[] = []
  let node: any = root
  const step = (segment: string) => {
    path.push(segment)
    node = isPlainObject(node) || Array.isArray(node) ? inDocumentPointerValue(node, `#/${segment}`) : undefined
  }
  const segments = pointer.split('/').slice(1)
  for (let i = 0; i < segments.length; i++) {
    const move = isPlainObject(node) ? moves.get(node) : undefined
    if (move && segments[i] === 'allOf' && move.hadMembers && /^\d+$/.test(segments[i + 1] ?? '')) {
      step('allOf')
      step(String(Number(segments[++i]) + 1))
      continue
    }
    if (move && inDocumentPointerValue(node, `#/${segments[i]}`) === undefined) {
      // Not here any more; or it never was, and the pointer meant to go through the `$ref`
      step('allOf')
      step(String(move.keys.includes(segments[i]) ? move.to : 0))
    }
    step(segments[i])
  }
  return `/${path.join('/')}`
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
