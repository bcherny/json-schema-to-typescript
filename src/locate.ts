import type {Event} from 'js-yaml'
import {jsYaml} from './yaml'

/*
 * Finds where in the text of a file something is, to point at it in an error. Only used once there is an error, so
 * that reading a schema costs nothing more.
 */

/** The offsets that something starts and ends at */
export type Range = [start: number, end: number]

interface Node {
  range: Range
  /** By key or index */
  members?: Map<string, {key?: Range; value: Node}>
}

const MAX_WIDTH = 100

/** The text of a file, JSON (which YAML's parser reads as well) or YAML */
export class SourceText {
  private readonly lines: string[]
  /** The offset of each line */
  private readonly starts: number[] = []
  private root?: Node

  constructor(readonly text: string) {
    let start = 0
    this.lines = text.split('\n')
    for (const line of this.lines) {
      this.starts.push(start)
      start += line.length + 1
    }
  }

  /**
   * Where the value at `path` is, or the key of one that spans lines. If that isn't there (YAML can merge it in from
   * elsewhere), then the closest thing around it.
   */
  locate(path: readonly string[]): Range | undefined {
    try {
      this.root ??= parseNodes(this.text)
    } catch {
      return undefined
    }
    let node = this.root
    let range = node?.range
    for (const key of path) {
      const member = node?.members?.get(key)
      if (!member) {
        break
      }
      node = member.value
      // (a YAML key with nothing after it has a value that is nowhere)
      range = (node.members || node.range[0] < 0) && member.key ? member.key : node.range
    }
    return range && range[0] >= 0 ? range : undefined
  }

  /**
   * The place in the file as terminals and editors link it, and its line, with the one before it:
   *
   *   person.json:4:19
   *   3 |   "properties": {
   *   4 |     "age": {"type": "int"}
   *     |                     ^^^^^
   */
  show(file: string, [start, end]: Range): string {
    let index = 0
    for (let after = this.starts.length; after - index > 1;) {
      const middle = (index + after) >> 1
      if (this.starts[middle] <= start) {
        index = middle
      } else {
        after = middle
      }
    }
    const column = start - this.starts[index]
    const line = this.lines[index].replace(/\r$/, '')
    // A schema can be on one long line: show the part around it
    const from = line.length > MAX_WIDTH ? Math.max(0, column - MAX_WIDTH / 2) : 0
    const shown = (_: string) => _.slice(from, from + MAX_WIDTH).replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
    const width = String(index + 1).length
    const row = (label: number | string, source: string) => `  ${String(label).padStart(width)} | ${source}`.trimEnd()
    const length = Math.min(Math.max(1, end - start), Math.max(1, shown(line).length - (column - from)))
    return [
      `  ${file}:${index + 1}:${column + 1}`,
      ...(index > 0 ? [row(index, shown(this.lines[index - 1]))] : []),
      row(index + 1, shown(line)),
      row('', ' '.repeat(column - from) + '^'.repeat(length)),
    ].join('\n')
  }
}

function parseNodes(text: string): Node | undefined {
  const {EVENT_ID, getScalarValue, parseEvents} = jsYaml()
  const events = parseEvents(text, {maxDepth: 10_000})
  const anchors = new Map<string, Node>()
  let at = 0

  function next(): Node {
    const event = events[at++]
    if (event.type === EVENT_ID.ALIAS) {
      const range: Range = [event.anchorStart, event.anchorEnd]
      return {range, members: anchors.get(text.slice(...range))?.members}
    }
    const node: Node = {range: rangeOf(event)}
    if ('anchorStart' in event && event.anchorStart >= 0) {
      anchors.set(text.slice(event.anchorStart, event.anchorEnd), node)
    }
    if (event.type === EVENT_ID.MAPPING || event.type === EVENT_ID.SEQUENCE) {
      node.members = new Map()
      for (let i = 0; events[at].type !== EVENT_ID.POP; i++) {
        if (event.type === EVENT_ID.SEQUENCE) {
          node.members.set(String(i), {value: next()})
          continue
        }
        const key = events[at]
        const {range} = next()
        const name = key.type === EVENT_ID.SCALAR ? getScalarValue(text, key) : text.slice(...range)
        node.members.set(name, {key: range, value: next()})
      }
      at++
    }
    return node
  }

  at = events.findIndex(_ => _.type === EVENT_ID.DOCUMENT) + 1
  return at > 0 && at < events.length ? next() : undefined
}

function rangeOf(event: Event): Range {
  const {EVENT_ID, SCALAR_STYLE} = jsYaml()
  if (event.type === EVENT_ID.SCALAR) {
    const quote = event.style === SCALAR_STYLE.DOUBLE_QUOTED || event.style === SCALAR_STYLE.SINGLE_QUOTED ? 1 : 0
    return [event.valueStart - quote, event.valueEnd + quote]
  }
  const start = 'start' in event ? event.start : 0
  return [start, start + 1]
}

const JSON_TOKEN =
  /[ \t\r\n]*(?:([{}[\],:])|("(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[\da-fA-F]{4}))*")|(?:-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null)(?![\w.+-]))/y

/** Where text stops being JSON. V8 only says so in some of its messages */
export function findJSONError(text: string): Range {
  const open: string[] = []
  let expected: 'value' | 'item' | 'key' | 'member' | ':' | ',' = 'value'
  let start = 0
  for (;;) {
    JSON_TOKEN.lastIndex = start
    const match = JSON_TOKEN.exec(text)
    const from = start + /^[ \t\r\n]*/.exec(text.slice(start))![0].length
    if (!match) {
      return [from, Math.min(text.length, from + 1)]
    }
    const [token, mark, string] = match
    const end = start + token.length
    const closes = mark === (open[open.length - 1] === '{' ? '}' : ']') && open.length > 0
    if (closes && (expected === ',' || expected === 'item' || expected === 'member')) {
      open.pop()
      expected = ','
    } else if (expected === 'value' || expected === 'item') {
      if (mark && mark !== '{' && mark !== '[') {
        return [from, end]
      }
      if (mark) {
        open.push(mark)
      }
      expected = mark === '{' ? 'member' : mark === '[' ? 'item' : ','
    } else if (expected === 'key' || expected === 'member') {
      if (!string) {
        return [from, end]
      }
      expected = ':'
    } else if (mark === expected && open.length) {
      expected = mark === ',' && open[open.length - 1] === '{' ? 'key' : 'value'
    } else {
      return [from, end]
    }
    start = end
  }
}
