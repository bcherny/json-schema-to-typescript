/**
 * Which keys a regular expression in `patternProperties` is for, as TypeScript can say it: `^x-` is
 * `x-${string}`. A key type has text and `${string}`s only, so `^x-[a-z]+$` can't be said exactly. It gets the
 * same key type, which then is for more keys than the pattern.
 */

/** The text of a key, with ANYTHING wherever any text can be: `['x-', ANYTHING]` is `x-${string}` */
export type KeyTemplate = readonly (string | typeof ANYTHING)[]

export const ANYTHING = Symbol('${string}')

export interface PatternKeys {
  /** A key is in one of these if it matches the pattern */
  keys: KeyTemplate[]
  /** And only if. (Except that a `.` doesn't match a line break, which keys don't have) */
  isExact: boolean
}

/** More than this many keys are not worth listing: `(a|b|c|d)(a|b|c|d)(a|b|c|d)` is any key */
const MAX_KEYS = 50

/** Nor are keys this long, in characters that were put together to read them */
const MAX_STEPS = 1_000_000

const ANY_KEY: PatternKeys = {keys: [[ANYTHING]], isExact: false}

/** The keys that match `pattern`, or a few more: any key at all, if there is no better way to say it */
export function keysOfPattern(pattern: string): PatternKeys {
  try {
    new RegExp(pattern) // (what follows takes for granted that it is well-formed)
    return new PatternReader(pattern).read()
  } catch {
    return ANY_KEY
  }
}

/** Whether it is `[ANYTHING]`: plain `string` */
export function isAnyKey(key: KeyTemplate): boolean {
  return key.length === 1 && key[0] === ANYTHING
}

/** The only key that `key` is for, if there is only one */
export function onlyKey(key: KeyTemplate): string | undefined {
  return key.length === 0 ? '' : key.length === 1 && typeof key[0] === 'string' ? key[0] : undefined
}

export function matchesKey(key: KeyTemplate, name: string): boolean {
  const only = onlyKey(key)
  if (only !== undefined) {
    return name === only
  }
  const [start, end] = [key[0], key[key.length - 1]].map(_ => (typeof _ === 'string' ? _ : ''))
  if (name.length < start.length + end.length || !name.startsWith(start) || !name.endsWith(end)) {
    return false
  }
  // The texts in between are in the rest of the name, in this order, if they are each at the first place they can be
  let at = start.length
  return key.slice(1, -1).every(text => {
    if (typeof text !== 'string') {
      return true
    }
    const found = name.indexOf(text, at)
    at = found + text.length
    return found > -1 && at <= name.length - end.length
  })
}

/** Whether every key in `a` is also in `b` */
export function isWithin(a: KeyTemplate, b: KeyTemplate): boolean {
  // (a character that no pattern has stands for the text that can be anything)
  return matchesKey(b, a.map(_ => (typeof _ === 'string' ? _ : '\uffff')).join(''))
}

/** Whether a key can be in both. It may say yes where none can: only how they start and end is compared */
export function mayOverlap(a: KeyTemplate, b: KeyTemplate): boolean {
  const [nameOfA, nameOfB] = [onlyKey(a), onlyKey(b)]
  if (nameOfA !== undefined) {
    return matchesKey(b, nameOfA)
  }
  if (nameOfB !== undefined) {
    return matchesKey(a, nameOfB)
  }
  const [startOfA, startOfB] = [a, b].map(([_]) => (typeof _ === 'string' ? _ : ''))
  const [endOfA, endOfB] = [a, b].map(_ => _[_.length - 1]).map(_ => (typeof _ === 'string' ? _ : ''))
  return (
    (startOfA.startsWith(startOfB) || startOfB.startsWith(startOfA)) &&
    (endOfA.endsWith(endOfB) || endOfB.endsWith(endOfA))
  )
}

/** The pattern can't be read as key types */
class Unreadable extends Error {}

/** Reads a regular expression as every sequence of text and `ANYTHING` that it can match */
class PatternReader {
  private at = 0
  private isExact = true
  private steps = 0
  private readonly pattern: string[]

  constructor(pattern: string) {
    this.pattern = [...pattern]
  }

  read(): PatternKeys {
    const keys: KeyTemplate[] = []
    do {
      const isFromStart = this.take('^')
      const sequences = this.readSequence()
      const isToEnd = this.take('$')
      keys.push(
        ...sequences.map(_ => [
          ...(isFromStart ? [] : ([ANYTHING] as const)),
          ..._,
          ...(isToEnd ? [] : ([ANYTHING] as const)),
        ]),
      )
    } while (this.take('|'))
    if (this.at < this.pattern.length) {
      throw new Unreadable() // (a `^` or `$` in the middle)
    }
    const all = this.limit(keys)
    // (`a` and `a${string}`: the second has both)
    const isPartOfOther = (a: KeyTemplate) => all.some(b => a !== b && b.includes(ANYTHING) && isWithin(a, b))
    return {keys: all.filter(_ => !isPartOfOther(_)), isExact: this.isExact}
  }

  /** What is left up to the next `|`, `)`, `$` or the end */
  private readSequence(): KeyTemplate[] {
    let sequences: KeyTemplate[] = [[]]
    while (this.at < this.pattern.length && !['|', ')', '$'].includes(this.pattern[this.at])) {
      const text = this.readText()
      const next = text ? [[text]] : this.readTerm()
      sequences = this.limit(sequences.flatMap(start => next.map(end => [...start, ...end])))
    }
    return sequences
  }

  /** Characters that stand for themselves, up to one with a `*`, `+`, `?` or `{1,2}` after it */
  private readText(): string {
    const start = this.at
    while (this.at < this.pattern.length && !'\\^$.*+?()[]{}|'.includes(this.pattern[this.at])) {
      this.at++
    }
    if (this.at > start && '*+?{'.includes(this.pattern[this.at] ?? ' ')) {
      this.at--
    }
    return this.pattern.slice(start, this.at).join('')
  }

  /** One character, class or group, with the `*`, `+`, `?` or `{1,2}` after it */
  private readTerm(): KeyTemplate[] {
    const isDot = this.pattern[this.at] === '.'
    const wasExact = this.isExact
    const atom = this.readAtom()
    if (!'*+?{'.includes(this.pattern[this.at] ?? ' ')) {
      return atom
    }
    const [quantifier] = /^(?:[*+?]|\{\d+(?:,\d*)?\})/.exec(this.pattern.slice(this.at, this.at + 20).join('')) ?? []
    if (quantifier === undefined) {
      return atom
    }
    this.at += quantifier.length
    this.take('?') // as few as possible: it matches the same keys
    if (quantifier === '?') {
      return [...atom, []]
    }
    if (quantifier === '*' && isDot) {
      this.isExact = wasExact
    } else {
      this.isExact = false
    }
    return [[ANYTHING]]
  }

  private readAtom(): KeyTemplate[] {
    const character = this.pattern[this.at++]
    switch (character) {
      case '(':
        return this.readGroup()
      case '[':
        return this.readClass()
      case '\\': {
        const escaped = this.readEscape()
        return escaped === undefined ? this.approximately([[ANYTHING]]) : [[escaped]]
      }
      case '.':
        return this.approximately([[ANYTHING]])
      case '^':
        throw new Unreadable()
      default:
        return [[character]]
    }
  }

  /** (After the `(`) */
  private readGroup(): KeyTemplate[] {
    if (this.take('?') && !this.take(':')) {
      throw new Unreadable() // (a condition on the text around it, or a name)
    }
    const alternatives: KeyTemplate[] = []
    do {
      alternatives.push(...this.readSequence())
      if (alternatives.length > MAX_KEYS) {
        throw new Unreadable()
      }
    } while (this.take('|'))
    if (!this.take(')')) {
      throw new Unreadable() // (a `$` in the group)
    }
    return alternatives
  }

  /** (After the `[`.) One with a single character, as in `[.]`, is a way to escape it */
  private readClass(): KeyTemplate[] {
    const isNegated = this.take('^')
    const characters: (string | undefined)[] = []
    while (!this.take(']')) {
      const character = this.pattern[this.at++]
      characters.push(character === '\\' ? this.readEscape() : character)
    }
    const [only, ...others] = characters
    return !isNegated && only !== undefined && !others.length ? [[only]] : this.approximately([[ANYTHING]])
  }

  /** (After the `\`.) The character that it stands for, if it is one */
  private readEscape(): string | undefined {
    const character = this.pattern[this.at++]
    if (/[^a-z\d]/i.test(character)) {
      return character
    }
    if (/[dswDSW]/.test(character)) {
      return undefined
    }
    const rest = this.pattern.slice(this.at, this.at + 4).join('')
    const [code] = (character === 'x' ? /^[\da-f]{2}/i : character === 'u' ? /^[\da-f]{4}/i : /^(?!)/).exec(rest) ?? []
    if (code === undefined) {
      throw new Unreadable() // (`\b`, `\1`, `\p{L}`…)
    }
    this.at += code.length
    return String.fromCharCode(parseInt(code, 16))
  }

  private take(character: string): boolean {
    const isNext = this.pattern[this.at] === character
    if (isNext) {
      this.at++
    }
    return isNext
  }

  private approximately<T>(keys: T): T {
    this.isExact = false
    return keys
  }

  /** Joins what is next to each other, and gives up on too many */
  private limit(keys: KeyTemplate[]): KeyTemplate[] {
    const joined = new Map(
      keys.map(join).map(_ => [_.map(part => (part === ANYTHING ? '*' : `"${part}`)).join('\0'), _]),
    )
    this.steps += [...joined.keys()].reduce((sum, _) => sum + _.length, 0)
    if (joined.size > MAX_KEYS || this.steps > MAX_STEPS) {
      throw new Unreadable()
    }
    return [...joined.values()]
  }
}

function join(key: KeyTemplate): KeyTemplate {
  const joined: (string | typeof ANYTHING)[] = []
  for (const part of key) {
    const last = joined[joined.length - 1]
    if (typeof part === 'string' && typeof last === 'string') {
      joined[joined.length - 1] = last + part
    } else if (part !== last || typeof part === 'string') {
      joined.push(part)
    }
  }
  return joined
}
