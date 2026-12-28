import type {Options} from './'

/**
 * Tests strings against the regular expressions of a schema. `RegExp` tries one way to match after another, and for a
 * pattern such as `^(a+)+$` there are so many that it never ends. This follows all ways at once: each part of a
 * pattern takes the places in the text where it may start, and returns those where it can end.
 */

/** Places in the text, from 0 to its length */
type Places = ReadonlySet<number>

/** `direction` is -1 in a lookbehind, which is read from its end to its start */
type Part = (from: Places, direction: 1 | -1) => Places

const NOWHERE: Places = new Set()

/** For one text. Enough for real patterns and texts, and done within milliseconds */
const MAX_STEPS = 200_000

/** For everything that a compile tests. Enough for thousands of keys and patterns, and done within seconds */
const MAX_STEPS_IN_ALL = 200_000_000

/** `RegExp` is faster for the patterns that surely take fewer steps than this. Its steps are shorter, too */
const MAX_STEPS_OF_REGEXP = 100_000
const REGEXP_STEPS_PER_STEP = 10

/** It has a part that this can't follow, such as a backreference, or takes too many steps */
class Undecided extends Error {}

/**
 * The patterns that one compile tests, each read only once. When they have taken too many steps together, the rest is
 * undecided. It counts steps instead of watching a clock, so that a schema always gives the same types.
 */
export class Patterns {
  private stepsLeft = MAX_STEPS_IN_ALL
  private readonly known = new Map<string, Pattern>()

  /**
   * Whether some part of `text` matches `pattern`, or `undefined` if that can't be told in a reasonable time. Throws if
   * `RegExp` doesn't accept the pattern
   */
  test(pattern: string, text: string, flags: 'u' | ''): boolean | undefined {
    const id = `${flags}/${pattern}`
    let known = this.known.get(id)
    if (!known) {
      known = new Pattern(pattern, flags)
      this.known.set(id, known)
    }
    const {isMatch, steps} = known.test(text, this.stepsLeft)
    this.stepsLeft -= steps
    return isMatch
  }
}

const patternsOf = new WeakMap<object, Patterns>()

/** The same ones for the whole compile that has these options */
export function patternsFor(options: Options): Patterns {
  // (each compile has its own copy of `$refOptions`, and keeps it when it changes another option)
  const key = options.$refOptions ?? options
  let patterns = patternsOf.get(key)
  if (!patterns) {
    patterns = new Patterns()
    patternsOf.set(key, patterns)
  }
  return patterns
}

class Pattern {
  private readonly regExp: RegExp
  /** How often `RegExp` has more than one way to go on, or `Infinity` if that depends on the text */
  private readonly choices: number
  private matcher: PatternMatcher | undefined
  private isUnreadable = false

  constructor(
    private readonly pattern: string,
    private readonly flags: 'u' | '',
  ) {
    this.regExp = new RegExp(pattern, flags)
    // (it may count too many: an escaped `\+`, or the `?` of `+?`)
    this.choices = /\)[*+?{]/.test(pattern) ? Infinity : (pattern.replace(/\(\?/g, '(').match(/[*+?{|]/g)?.length ?? 0)
  }

  test(text: string, maxSteps: number): {isMatch: boolean | undefined; steps: number} {
    if (maxSteps <= 0) {
      return {isMatch: undefined, steps: 0}
    }
    // It can start at each character, and each `*` or the like can end at each
    const stepsOfRegExp = (text.length + 2) ** (this.choices + 1) * (this.pattern.length + 1)
    if (stepsOfRegExp <= MAX_STEPS_OF_REGEXP) {
      return {isMatch: this.regExp.test(text), steps: Math.ceil(stepsOfRegExp / REGEXP_STEPS_PER_STEP)}
    }
    if (this.isUnreadable) {
      return {isMatch: undefined, steps: 1}
    }
    try {
      this.matcher ??= new PatternMatcher(this.pattern, this.flags)
    } catch (error) {
      this.isUnreadable = isUndecided(error)
      return {isMatch: undefined, steps: 1}
    }
    return this.matcher.test(text, Math.min(maxSteps, MAX_STEPS))
  }
}

/** (A `RangeError`: groups in groups that are too deep for the stack) */
function isUndecided(error: unknown): true {
  if (error instanceof Undecided || error instanceof RangeError) {
    return true
  }
  throw error
}

export class PatternMatcher {
  private at = 0
  private readonly whole: Part
  private characters: readonly string[] = []
  private stepsLeft = 0

  /** The pattern has to be one that `RegExp` accepts */
  constructor(
    private readonly pattern: string,
    private readonly flags: 'u' | '',
  ) {
    this.whole = this.readAlternatives()
  }

  test(text: string, maxSteps: number): {isMatch: boolean | undefined; steps: number} {
    this.characters = this.flags ? [...text] : text.split('')
    this.stepsLeft = maxSteps
    let isMatch: boolean | undefined
    try {
      this.count(this.characters.length)
      isMatch = this.whole(new Set(Array(this.characters.length + 1).keys()), 1).size > 0
    } catch (error) {
      isUndecided(error)
    }
    return {isMatch, steps: maxSteps - this.stepsLeft}
  }

  /** What is left up to the next `)` or the end */
  private readAlternatives(): Part {
    const alternatives: Part[] = []
    do {
      alternatives.push(this.readSequence())
    } while (this.take('|'))
    if (alternatives.length === 1) {
      return alternatives[0]
    }
    return (from, direction) => {
      const ends = new Set<number>()
      for (const alternative of alternatives) {
        const found = alternative(from, direction)
        this.count(1 + found.size)
        found.forEach(_ => ends.add(_))
      }
      return ends
    }
  }

  private readSequence(): Part {
    const parts: Part[] = []
    while (this.at < this.pattern.length && !'|)'.includes(this.pattern[this.at])) {
      parts.push(this.readTerm())
    }
    const reversed = [...parts].reverse()
    return (from, direction) => {
      let places = from
      for (const part of direction === 1 ? parts : reversed) {
        if (!places.size) {
          return NOWHERE
        }
        this.count(1)
        places = part(places, direction)
      }
      return places
    }
  }

  /** One character, class, group or assertion, with the `*`, `+`, `?` or `{1,2}` after it */
  private readTerm(): Part {
    const atom = this.readAtom()
    const [quantifier, min, comma, max] = this.takeMatch(/[*+?]|\{(\d+)(?:(,)(\d*))?\}/y) ?? []
    if (quantifier === undefined) {
      return atom
    }
    this.take('?') // as few as possible: it matches the same texts
    switch (quantifier) {
      case '*':
        return this.repeat(atom, 0, Infinity)
      case '+':
        return this.repeat(atom, 1, Infinity)
      case '?':
        return this.repeat(atom, 0, 1)
      default:
        return this.repeat(atom, Number(min), max ? Number(max) : comma ? Infinity : Number(min))
    }
  }

  private repeat(part: Part, min: number, max: number): Part {
    return (from, direction) => {
      let places = from
      // (more often than there are characters, it has matched nothing at least once, and can do so again)
      for (let i = 0; i < Math.min(min, this.characters.length + 1) && places.size; i++) {
        this.count(1)
        places = part(places, direction)
      }
      const ends = new Set(places)
      this.count(ends.size)
      for (let i = min; i < max && places.size; i++) {
        places = new Set([...part(places, direction)].filter(_ => !ends.has(_)))
        places.forEach(_ => ends.add(_))
      }
      return ends
    }
  }

  private readAtom(): Part {
    const start = this.at
    const character = this.flags ? String.fromCodePoint(this.pattern.codePointAt(start)!) : this.pattern[start]
    this.at += character.length
    switch (character) {
      case '(':
        return this.readGroup()
      case '[':
        while (!this.take(']')) {
          this.at += this.pattern[this.at] === '\\' ? 2 : 1
        }
        return this.oneOf(this.pattern.slice(start, this.at))
      case '\\':
        return this.readEscape()
      case '.':
        return this.oneOf('.')
      case '^':
        return this.where(_ => _ === 0)
      case '$':
        return this.where(_ => _ === this.characters.length)
      default:
        return this.character(_ => _ === character)
    }
  }

  /** (After the `(`) */
  private readGroup(): Part {
    const [, look] = this.takeMatch(/\?(?::|(<?[=!])|<[^>]*>)/y) ?? []
    if (this.pattern[this.at] === '?') {
      throw new Undecided() // (flags for a part of the pattern, `(?i:x)`)
    }
    const part = this.readAlternatives()
    this.take(')')
    if (look === undefined) {
      return part
    }
    const [direction, isWanted] = [look.startsWith('<') ? -1 : 1, look.endsWith('=')] as const
    return this.where(_ => part(new Set([_]), direction).size > 0 === isWanted)
  }

  /** (After the `\`) */
  private readEscape(): Part {
    if (this.take('b')) {
      return this.where(_ => this.isWord(_ - 1) !== this.isWord(_))
    }
    if (this.take('B')) {
      return this.where(_ => this.isWord(_ - 1) === this.isWord(_))
    }
    // A backreference (`\1`, `\k<name>`), or what only patterns without the flag `u` have: `\012`, or a `\c` for itself
    if (this.takeMatch(/[1-9k]|0\d|c(?![a-zA-Z])/y)) {
      throw new Undecided()
    }
    const [escaped] = this.takeMatch(
      this.flags
        ? /u\{[^}]*\}|u[dD][89abAB]..\\u[dD][c-fC-F]..|u.{4}|x..|c.|[pP]\{[^}]*\}|[^]/y
        : /u[\da-fA-F]{4}|x[\da-fA-F]{2}|c.|[^]/y,
    )!
    return this.oneOf(`\\${escaped}`)
  }

  /** A character that `pattern` matches: a class, an escaped character or a `.` */
  private oneOf(pattern: string): Part {
    const regExp = new RegExp(`^${pattern}$`, this.flags)
    return this.character(_ => regExp.test(_))
  }

  private character(isMatch: (character: string) => boolean): Part {
    return (from, direction) => {
      this.count(from.size)
      const ends = new Set<number>()
      for (const place of from) {
        const character = this.characters[direction === 1 ? place : place - 1]
        if (character !== undefined && isMatch(character)) {
          ends.add(place + direction)
        }
      }
      return ends
    }
  }

  /** Matches no characters, only at some places */
  private where(isMatch: (place: number) => boolean): Part {
    return from => {
      this.count(from.size)
      return new Set([...from].filter(isMatch))
    }
  }

  private isWord(place: number): boolean {
    return /^\w$/.test(this.characters[place] ?? '')
  }

  private count(steps: number): void {
    this.stepsLeft -= steps
    if (this.stepsLeft < 0) {
      throw new Undecided()
    }
  }

  private take(character: string): boolean {
    const isNext = this.pattern[this.at] === character
    if (isNext) {
      this.at++
    }
    return isNext
  }

  private takeMatch(regExp: RegExp): RegExpExecArray | null {
    regExp.lastIndex = this.at
    const match = regExp.exec(this.pattern)
    this.at += match?.[0].length ?? 0
    return match
  }
}
