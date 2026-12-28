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

/** Enough for real patterns and texts, and done within milliseconds */
const MAX_STEPS = 200_000

/** It has a part that this can't follow, such as a backreference, or takes too many steps */
class Undecided extends Error {}

/**
 * Whether some part of `text` matches `pattern`, or `undefined` if that can't be told in a reasonable time. It is
 * decided by counting steps, not by a clock, so that a schema always gives the same types.
 *
 * Throws if `RegExp` doesn't accept the pattern.
 */
export function matchesPattern(pattern: string, text: string, flags: 'u' | ''): boolean | undefined {
  new RegExp(pattern, flags) // (what follows takes for granted that it is well-formed)
  try {
    return new PatternMatcher(pattern, text, flags).matches()
  } catch (error) {
    // (a `RangeError`: groups in groups that are too deep for the stack)
    if (error instanceof Undecided || error instanceof RangeError) {
      return undefined
    }
    throw error
  }
}

class PatternMatcher {
  private at = 0
  private steps = 0
  private readonly characters: readonly string[]

  constructor(
    private readonly pattern: string,
    text: string,
    private readonly flags: 'u' | '',
  ) {
    this.characters = this.flags ? [...text] : text.split('')
  }

  matches(): boolean {
    const part = this.readAlternatives()
    return part(new Set(Array(this.characters.length + 1).keys()), 1).size > 0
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
    this.steps += steps
    if (this.steps > MAX_STEPS) {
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
