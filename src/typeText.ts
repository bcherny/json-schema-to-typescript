const NEWLINE = /[\n\r\u2028\u2029]/
const OPENING: Record<string, string> = {'(': ')', '[': ']', '{': '}'}
/** What an operand follows */
const PREFIXES = new Set([
  ...['abstract', 'asserts', 'extends', 'import', 'infer', 'is', 'keyof', 'new', 'readonly', 'typeof', 'unique'],
])
const INFIXES = new Set(['extends', 'is'])
/** (whitespace and comments; words and numbers; `=>`; anything else is one character) */
const TOKEN =
  /(?:\s|\/\/[^\n\r\u2028\u2029]*|\/\*[^]*?\*\/)+|-?\d[\w.]*|[\p{L}\p{Nl}$_][\p{L}\p{N}\p{M}\p{Pc}$]*|=>|[^]/uy

/**
 * Whether text from a schema's `tsType` is one type and nothing else, so that it can't add a statement to a file that
 * runs: `string; steal()` isn't. Rather too strict than too loose.
 */
export function isOneType(text: string): boolean {
  const end = endOfType(text, 0, undefined)
  return end === text.length
}

/** Where what starts at `from` ends: after `closing`, or at the end of the text. Undefined if it is not a type */
function endOfType(text: string, from: number, closing: string | undefined): number | undefined {
  let at = from
  let last = '' // the token before this one, or the closing bracket of a pair
  let isNewLine = false
  while (at < text.length) {
    TOKEN.lastIndex = at
    const [token] = TOKEN.exec(text)!
    if (closing !== undefined && token === closing) {
      return at + 1
    }
    if (/^(?:\s|\/[/*])/.test(token)) {
      isNewLine ||= NEWLINE.test(token)
      at += token.length
      continue
    }
    // Within brackets, whatever is there is part of the type
    if (closing === undefined && !mayFollow(last, token, isNewLine)) {
      return undefined
    }
    isNewLine = false
    last = token
    if (token in OPENING) {
      last = OPENING[token]
      at = endOfType(text, at + 1, last) ?? NaN
    } else if (token === '"' || token === "'") {
      at = endOfString(text, at)
    } else if (token === '`') {
      at = endOfTemplate(text, at)
    } else if (')]}'.includes(token)) {
      return undefined
    } else {
      at += token.length
    }
    if (Number.isNaN(at)) {
      return undefined
    }
  }
  return closing === undefined && last !== '' ? at : undefined
}

function mayFollow(last: string, token: string, isNewLine: boolean): boolean {
  const endsType = /^["'`)\]}>]$|^[-\p{L}\p{N}$_]/u.test(last) && !PREFIXES.has(last)
  if (/^(?:=>|[|&?:.,>])$/.test(token) || INFIXES.has(token)) {
    return true
  }
  if (token === '<' || token === '[') {
    return !endsType || !isNewLine
  }
  if (token === '(') {
    // (`f()` is no type, but `new () => T`, `import("…")` and `<T>(value: T) => T` are)
    return !endsType || (last === '>' && !isNewLine)
  }
  return /^["'`{]$|^-?[\p{L}\p{N}$_]/u.test(token) && !endsType
}

function endOfString(text: string, from: number): number {
  const string = /(["'])(?:(?!\1)[^\\\n\r\u2028\u2029]|\\[^\n\r\u2028\u2029])*\1/y
  string.lastIndex = from
  return string.test(text) ? string.lastIndex : NaN
}

function endOfTemplate(text: string, from: number): number {
  for (let at = from + 1; at < text.length; at++) {
    if (text[at] === '`') {
      return at + 1
    }
    if (text[at] === '\\') {
      at++
    } else if (text.startsWith('${', at)) {
      at = (endOfType(text, at + 2, '}') ?? NaN) - 1
    }
  }
  return NaN
}
