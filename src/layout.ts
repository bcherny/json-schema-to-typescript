/**
 * Lays out the generated TypeScript the way Prettier would, without Prettier: the generator describes
 * its text as a `Doc`, which says where lines may break, and `print` decides which of them do.
 * It is the algorithm that Prettier uses (https://prettier.io/docs/commands), cut down to what types need.
 */

/** How to lay out the generated code. The names and values are those of Prettier's options. */
export interface Style {
  /** Print spaces in objects that are on one line: `{ a: 1 }` */
  bracketSpacing: boolean
  /** `auto` is `lf` */
  endOfLine: 'auto' | 'cr' | 'crlf' | 'lf'
  /** Print an object type on one line if it fits (`collapse`), or never. Interfaces always take more. */
  objectWrap: 'collapse' | 'preserve'
  /** Break lines that are longer than this, where possible */
  printWidth: number
  /** Quote property names only where needed, or all of an object's if one of them needs it. `preserve` is `as-needed` */
  quoteProps: 'as-needed' | 'consistent' | 'preserve'
  /** End declarations and properties with a semicolon */
  semi: boolean
  /** Use single quotes for strings, unless that takes more escapes */
  singleQuote: boolean
  /** Spaces per level of indentation */
  tabWidth: number
  /** End the last line of enums and of tuples over several lines with a comma */
  trailingComma: 'all' | 'es5' | 'none'
  /** Indent with tabs */
  useTabs: boolean
}

/** Text that is not laid out yet. A string is printed as it is, line breaks included. */
export type Doc = string | Doc[] | Group | Line | Indent | IfBreak | Fluid

/** `contents` on one line if it fits, else with a line break at each `line` directly in it */
type Group = {type: 'group'; contents: Doc; breaks: boolean}
/** A line break or, if its group fits on a line, `flat`. `hard`: always a line break. */
type Line = {type: 'line'; flat: string; hard: boolean}
/** `contents` with its lines a level further in, or two spaces (`align`) */
type Indent = {type: 'indent'; contents: Doc; align: boolean}
type IfBreak = {type: 'ifBreak'; broken: Doc; flat: Doc}
/** `contents` after a space or, if not even its start fits there, on the next line */
type Fluid = {type: 'fluid'; contents: Doc}

export const line: Line = {type: 'line', flat: ' ', hard: false}
export const softline: Line = {type: 'line', flat: '', hard: false}
export const hardline: Line = {type: 'line', flat: '\n', hard: true}

export function group(contents: Doc, breaks = false): Doc {
  return {type: 'group', contents, breaks: breaks || hasLineBreak(contents)}
}

export function indent(contents: Doc): Doc {
  return {type: 'indent', contents, align: false}
}

export function align(contents: Doc): Doc {
  return {type: 'indent', contents, align: true}
}

export function ifBreak(broken: Doc, flat: Doc = ''): Doc {
  return {type: 'ifBreak', broken, flat}
}

export function fluid(contents: Doc): Doc {
  return {type: 'fluid', contents}
}

export function join(separator: Doc, docs: Doc[]): Doc[] {
  return docs.flatMap((doc, i) => (i === 0 ? [doc] : [separator, doc]))
}

/** Whether `doc` can't be on one line */
function hasLineBreak(doc: Doc): boolean {
  if (typeof doc === 'string') {
    return doc.includes('\n')
  }
  if (Array.isArray(doc)) {
    return doc.some(hasLineBreak)
  }
  switch (doc.type) {
    case 'group':
      return doc.breaks
    case 'line':
      return doc.hard
    case 'ifBreak':
      return false
    default:
      return hasLineBreak(doc.contents)
  }
}

/** `doc` with no line breaks but those it can't do without, and nothing indented: to compare it with others */
export function flatten(doc: Doc): string {
  if (typeof doc === 'string') {
    return doc
  }
  if (Array.isArray(doc)) {
    return doc.map(flatten).join('')
  }
  switch (doc.type) {
    case 'line':
      return doc.flat
    case 'ifBreak':
      return flatten(doc.flat)
    default:
      return flatten(doc.contents)
  }
}

/** `tabs` levels, and then `aligned` times two spaces (which count as levels once another one follows) */
type Indentation = {tabs: number; aligned: number; text: string; width: number}
/** `isFlat`: its lines are not to break (other than hard ones, and those in a group that `breaks`) */
type Command = {doc: Doc; indentation: Indentation; isFlat: boolean}

export function print(doc: Doc, style: Style): string {
  let output = ''
  /** What is on the current line so far */
  let current = ''
  let column = 0
  const commands: Command[] = [{doc, indentation: {tabs: 0, aligned: 0, text: '', width: 0}, isFlat: false}]

  function write(text: string): void {
    const start = text.lastIndexOf('\n') + 1
    if (start > 0) {
      output += current + text.slice(0, start)
      current = ''
      column = 0
    }
    current += start > 0 ? text.slice(start) : text
    column += widthOf(start > 0 ? text.slice(start) : text)
  }

  function breakLine({text, width}: Indentation): void {
    // (just the space before a line break that took its place: two at the end of a comment's line mean something)
    const end = current.trimEnd().length
    output += (end === 0 || current.length === end + 1 ? current.slice(0, end) : current) + '\n'
    current = text
    column = width
  }

  while (commands.length) {
    const command = commands.pop()!
    const {doc, indentation, isFlat} = command
    if (typeof doc === 'string') {
      write(doc)
    } else if (Array.isArray(doc)) {
      for (let i = doc.length - 1; i >= 0; i--) {
        commands.push({doc: doc[i], indentation, isFlat})
      }
    } else {
      switch (doc.type) {
        case 'line':
          if (isFlat && !doc.hard) {
            write(doc.flat)
          } else {
            breakLine(indentation)
          }
          break
        case 'group': {
          const fitsOnLine =
            !doc.breaks && (isFlat || fits({...command, doc: doc.contents, isFlat: true}, commands, column, style))
          commands.push({doc: doc.contents, indentation, isFlat: fitsOnLine})
          break
        }
        case 'indent':
          commands.push({doc: doc.contents, indentation: indented(indentation, doc.align, style), isFlat})
          break
        case 'ifBreak':
          commands.push({doc: isFlat ? doc.flat : doc.broken, indentation, isFlat})
          break
        case 'fluid': {
          const contents = {doc: doc.contents, indentation, isFlat}
          if (isFlat || fits({...command, doc: ' ', isFlat: true}, [...commands, contents], column, style)) {
            write(' ')
          } else {
            contents.indentation = indented(indentation, false, style)
            breakLine(contents.indentation)
          }
          commands.push(contents)
        }
      }
    }
  }
  return output + current
}

function indented({tabs, aligned}: Indentation, isAlign: boolean, {tabWidth, useTabs}: Style): Indentation {
  if (!useTabs) {
    // (all of it is spaces, so `tabs` is as good a place as any to add them up)
    const width = tabs + (isAlign ? 2 : tabWidth)
    return {tabs: width, aligned: 0, text: ' '.repeat(width), width}
  }
  const levels = isAlign ? tabs : tabs + aligned + 1
  const pairs = isAlign ? aligned + 1 : 0
  return {
    tabs: levels,
    aligned: pairs,
    text: '\t'.repeat(levels) + '  '.repeat(pairs),
    width: levels * tabWidth + pairs * 2,
  }
}

/** Whether `next`, and what comes after it (`rest`, last one first) up to the first line break, fits on the line */
function fits(next: Command, rest: Command[], column: number, {printWidth}: Style): boolean {
  let remaining = printWidth - column
  /** A space at the end of a line gets removed, so it counts once there is something behind it */
  let pendingSpace = 0
  let restIndex = rest.length
  const commands: Pick<Command, 'doc' | 'isFlat'>[] = [next]
  while (remaining >= 0) {
    const command = commands.pop() ?? rest[--restIndex]
    if (!command) {
      return true
    }
    const {doc, isFlat} = command
    if (typeof doc === 'string') {
      if (doc !== '') {
        const end = doc.indexOf('\n')
        remaining -= pendingSpace + widthOf(end < 0 ? doc : doc.slice(0, end))
        pendingSpace = 0
        if (end >= 0) {
          return remaining >= 0
        }
      }
    } else if (Array.isArray(doc)) {
      for (let i = doc.length - 1; i >= 0; i--) {
        commands.push({doc: doc[i], isFlat})
      }
    } else {
      switch (doc.type) {
        case 'line':
          if (!isFlat || doc.hard) {
            return true
          }
          pendingSpace = doc.flat.length
          break
        case 'group':
          commands.push({doc: doc.contents, isFlat: isFlat && !doc.breaks})
          break
        case 'ifBreak':
          commands.push({doc: isFlat ? doc.flat : doc.broken, isFlat})
          break
        case 'fluid':
          if (!isFlat) {
            return true
          }
          pendingSpace = 1
          commands.push({doc: doc.contents, isFlat})
          break
        case 'indent':
          commands.push({doc: doc.contents, isFlat})
      }
    }
  }
  return false
}

const WIDE =
  /[\u1100-\u115f\u2e80-\u303e\u3041-\ua4cf\ua960-\ua97f\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff01-\uff60\uffe0-\uffe6\u{20000}-\u{3fffd}]|\p{Emoji_Presentation}/u

/** The columns `text` takes up in a fixed-width font */
export function widthOf(text: string): number {
  if (/^[ -~]*$/.test(text)) {
    return text.length
  }
  let width = 0
  for (const character of text.replace(/[\p{Cc}\u0300-\u036f\ufe00-\ufe0f]/gu, '')) {
    width += WIDE.test(character) ? 2 : 1
  }
  return width
}

const LINE_ENDINGS = {auto: '\n', cr: '\r', crlf: '\r\n', lf: '\n'}

/** The finished file: a comment and the parts of the code, with a blank line between them */
export function toFile(
  [header, ...parts]: [string | undefined, ...string[]],
  {endOfLine = 'lf'}: Partial<Style>,
): string {
  const text = [(header || '').trim().replace(/\r\n?/g, '\n'), ...parts].filter(_ => _ !== '').join('\n\n') + '\n'
  const newline = LINE_ENDINGS[endOfLine]
  return newline === '\n' ? text : text.replace(/\n/g, newline)
}
