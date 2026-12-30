import type {Options} from './'

/**
 * Tests strings against the regular expressions of a schema. `RegExp` tries one way to match after another, and for a
 * pattern such as `^(a+)+$` there are so many that it never ends. So this first works out how many steps that can take
 * at most. If those are too many, it follows all ways at once: each part of a pattern takes the places in the text where
 * it may start, and returns those where it can end.
 */

/** For one text. Enough for real patterns and texts, and done within milliseconds */
const MAX_STEPS = 1_000_000

/** For everything that a compile tests. Enough for thousands of keys and patterns, and done within seconds */
const MAX_STEPS_IN_ALL = 100_000_000

/** What `RegExp` may take for one text, in its own steps, which are shorter. More if this can't decide it in fewer */
const MAX_STEPS_OF_REGEXP = 100_000
const MAX_STEPS_OF_REGEXP_AFTER_ALL = 5_000_000
const REGEXP_STEPS_PER_STEP = 100

/** That text in a pattern is compared with */
const CHARACTERS_PER_STEP = 20

/** Reading a pattern takes memory: up to 100 bytes for each character */
const MAX_LENGTH = 1_000_000
const STEPS_TO_READ_CHARACTER = 50

/** It has a part that this can't follow, such as a backreference, or takes too many steps */
class Undecided extends Error {}

/**
 * The patterns that one compile tests, each read only once. When they have taken too many steps together, the rest is
 * undecided. It counts steps instead of watching a clock, so that a schema always gives the same types.
 */
export class Patterns {
  private stepsLeft = MAX_STEPS_IN_ALL
  private readonly known = new Map<string, KnownPattern | Error>()

  /**
   * Whether some part of `text` matches `pattern`, or `undefined` if that can't be told in a reasonable time. Throws if
   * `RegExp` doesn't accept the pattern
   */
  test(pattern: string, text: string, flags: 'u' | ''): boolean | undefined {
    const known = this.read(pattern, flags)
    // (remembered, so that the answer stays the same when no steps are left)
    if (!known.results.has(text)) {
      known.results.set(text, this.decide(known, text))
    }
    return known.results.get(text)
  }

  private decide({pattern, regExp, reader}: KnownPattern, text: string): boolean | undefined {
    if (!reader || this.stepsLeft <= 0) {
      return undefined
    }
    if (!reader.knowsSteps(text.length)) {
      this.stepsLeft -= pattern.length // (it goes through the whole pattern)
    }
    const stepsOfRegExp = reader.stepsOfRegExp(text.length)
    const steps = Math.ceil(stepsOfRegExp / REGEXP_STEPS_PER_STEP)
    const mayUseRegExp = stepsOfRegExp <= MAX_STEPS_OF_REGEXP_AFTER_ALL
    if (stepsOfRegExp > MAX_STEPS_OF_REGEXP) {
      const followed = reader.follow(text, Math.max(0, Math.min(this.stepsLeft, mayUseRegExp ? steps : MAX_STEPS)))
      this.stepsLeft -= followed.steps
      if (followed.isMatch !== undefined || !mayUseRegExp || this.stepsLeft <= 0) {
        return followed.isMatch
      }
    }
    this.stepsLeft -= steps
    return regExp.test(text)
  }

  private read(pattern: string, flags: 'u' | ''): KnownPattern {
    const id = `${flags}/${pattern}`
    let known = this.known.get(id)
    if (!known) {
      known = this.readNew(pattern, flags)
      this.known.set(id, known)
    }
    if (known instanceof Error) {
      throw known
    }
    return known
  }

  private readNew(pattern: string, flags: 'u' | ''): KnownPattern | Error {
    let regExp: RegExp
    try {
      regExp = new RegExp(pattern, flags)
    } catch (error) {
      return error as Error
    }
    const steps = pattern.length * STEPS_TO_READ_CHARACTER
    const isTooLong = pattern.length > MAX_LENGTH || steps > this.stepsLeft
    const reader = isTooLong ? undefined : unlessUndecided(() => new PatternReader(pattern, flags))
    this.stepsLeft -= isTooLong ? 0 : steps
    return {pattern, regExp, reader, results: new Map()}
  }
}

interface KnownPattern {
  pattern: string
  regExp: RegExp
  /** Not if the pattern is too long */
  reader: PatternReader | undefined
  /** By text */
  results: Map<string, boolean | undefined>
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

function unlessUndecided<T>(decide: () => T): T | undefined {
  try {
    return decide()
  } catch (error) {
    // (a `RangeError`: groups in groups that are too deep for the stack)
    if (error instanceof Undecided || error instanceof RangeError) {
      return undefined
    }
    throw error
  }
}

/** Places in the text, from 0 to its length */
type Places = ReadonlySet<number>

/** -1 in a lookbehind, which is read from its end to its start */
type Direction = 1 | -1

interface Part {
  endsOf(from: Places, direction: Direction): Places
  effort(length: number): Effort
}

/** What `RegExp` does at most to match a part from one place, in a text of some length */
interface Effort {
  /** In how many ways it can match. For each of them, `RegExp` may try all that follows */
  ways: number
  /** To try them all */
  steps: number
}

const ONE_STEP: Effort = {ways: 1, steps: 1}
const NOWHERE: Places = new Set()

/** The pattern has to be one that `RegExp` accepts */
export class PatternReader {
  private at = 0
  private readonly alternatives: {parts: Part[]; isFromStart: boolean}[] = []
  private readonly classes = new Map<string, RegExp>()
  private readonly knownSteps = new Map<number, number>()
  private characters: readonly string[] = []
  private stepsLeft = 0

  constructor(
    private readonly pattern: string,
    private readonly flags: 'u' | '',
  ) {
    do {
      const isFromStart = this.pattern[this.at] === '^'
      this.alternatives.push({parts: this.readSequence(), isFromStart})
    } while (this.take('|'))
  }

  knowsSteps(length: number): boolean {
    return this.knownSteps.has(length)
  }

  /** How many steps `RegExp` takes at most to test a text of this length */
  stepsOfRegExp(length: number): number {
    let steps = this.knownSteps.get(length)
    if (steps === undefined) {
      const efforts = unlessUndecided(() =>
        this.alternatives.map(_ => effortOfSequence(_.parts, length).steps * (_.isFromStart ? 1 : length + 1) + length),
      )
      steps = efforts?.reduce((sum, _) => sum + _, 0) ?? Infinity
      this.knownSteps.set(length, steps)
    }
    return steps
  }

  /** Tests `text` without `RegExp` */
  follow(text: string, maxSteps: number): {isMatch: boolean | undefined; steps: number} {
    this.characters = this.flags ? [...text] : text.split('')
    this.stepsLeft = maxSteps
    const isMatch = unlessUndecided(() => {
      this.count(this.characters.length)
      const everywhere = new Set(Array(this.characters.length + 1).keys())
      return this.alternatives.some(_ => this.endsOfSequence(_.parts, everywhere, 1).size > 0)
    })
    return {isMatch, steps: maxSteps - this.stepsLeft}
  }

  /** What is left up to the next `|`, `)` or the end */
  private readSequence(): Part[] {
    const parts: Part[] = []
    while (this.at < this.pattern.length && !'|)'.includes(this.pattern[this.at])) {
      // Text, but not its last character if that has a quantifier
      const [text] = this.takeMatch(
        this.flags ? /[^\\^$.*+?()[\]{}|]+(?![*+?{])/uy : /[^\\^$.*+?()[\]{}|]+(?![*+?{])/y,
      ) ?? ['']
      parts.push(text.length > 1 ? this.text(text) : text ? this.character(text) : this.readTerm())
    }
    return parts
  }

  private endsOfSequence(parts: Part[], from: Places, direction: Direction): Places {
    let places = from
    for (let i = 0; i < parts.length; i++) {
      if (!places.size) {
        return NOWHERE
      }
      this.count(1)
      places = parts[direction === 1 ? i : parts.length - 1 - i].endsOf(places, direction)
    }
    return places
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
    return {
      endsOf: (from, direction) => {
        let places = from
        // (more often than there are characters, it has matched nothing at least once, and can do so again)
        for (let i = 0; i < Math.min(min, this.characters.length + 1) && places.size; i++) {
          this.count(1)
          places = part.endsOf(places, direction)
        }
        const ends = new Set(places)
        this.count(ends.size)
        for (let i = min; i < max && places.size; i++) {
          places = new Set([...part.endsOf(places, direction)].filter(_ => !ends.has(_)))
          places.forEach(_ => ends.add(_))
        }
        return ends
      },
      effort: length => {
        const times = Math.max(min, Math.min(max, length + 1))
        if (!times) {
          return ONE_STEP
        }
        const {ways, steps} = part.effort(length)
        return ways === 1
          ? {ways: times - min + 1, steps: 1 + times * steps}
          : {ways: (times + 1) * ways ** times, steps: 1 + times * ways ** times * steps}
      },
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
        return this.character(character)
    }
  }

  /** (After the `(`) */
  private readGroup(): Part {
    const [, look, flags] = this.takeMatch(/\?(?:(<?[=!])|<[^>]*>|([^:]*):)/y) ?? []
    const sequences: Part[][] = []
    do {
      sequences.push(this.readSequence())
    } while (this.take('|'))
    this.take(')')
    const effort = (length: number) => {
      const efforts = sequences.map(_ => effortOfSequence(_, length))
      return {ways: sum(efforts.map(_ => _.ways)), steps: 1 + sum(efforts.map(_ => _.steps))}
    }
    if (flags) {
      return onlyForRegExp(effort) // (`(?i:x)`)
    }
    const endsOf = (from: Places, direction: Direction) => {
      if (sequences.length === 1) {
        return this.endsOfSequence(sequences[0], from, direction)
      }
      const ends = new Set<number>()
      for (const sequence of sequences) {
        const found = this.endsOfSequence(sequence, from, direction)
        this.count(1 + found.size)
        found.forEach(_ => ends.add(_))
      }
      return ends
    }
    if (look === undefined) {
      return {endsOf, effort}
    }
    const [direction, isWanted] = [look.startsWith('<') ? -1 : 1, look.endsWith('=')] as const
    const isMatch = (_: number) => endsOf(new Set([_]), direction).size > 0 === isWanted
    return {...this.where(isMatch), effort: _ => ({ways: 1, steps: effort(_).steps})}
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
    if (this.takeMatch(/[1-9]\d*|k(?:<[^>]*>)?|0\d+|c(?![a-zA-Z])/y)) {
      return onlyForRegExp(length => ({ways: 1, steps: length + 1}))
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
    let regExp = this.classes.get(pattern)
    if (!regExp) {
      regExp = new RegExp(`^${pattern}$`, this.flags)
      this.classes.set(pattern, regExp)
    }
    return this.move(1, place => regExp.test(this.characters[place]))
  }

  private character(character: string): Part {
    return this.move(1, place => this.characters[place] === character)
  }

  private text(text: string): Part {
    const characters = this.flags ? [...text] : text.split('')
    return this.move(characters.length, place => {
      let i = 0
      while (i < characters.length && characters[i] === this.characters[place + i]) {
        i++
      }
      this.count(i / CHARACTERS_PER_STEP)
      return i === characters.length
    })
  }

  /** Matches so many characters, if `isMatch` says so of the place of the first */
  private move(size: number, isMatch: (place: number) => boolean): Part {
    return {
      endsOf: (from, direction) => {
        this.count(from.size)
        const ends = new Set<number>()
        for (const place of from) {
          const start = direction === 1 ? place : place - size
          if (start >= 0 && start + size <= this.characters.length && isMatch(start)) {
            ends.add(place + size * direction)
          }
        }
        return ends
      },
      effort: length => (size === 1 ? ONE_STEP : {ways: 1, steps: Math.min(size, length + 1)}),
    }
  }

  /** Matches no characters, only at some places */
  private where(isMatch: (place: number) => boolean): Part {
    return {
      endsOf: from => {
        this.count(from.size)
        return new Set([...from].filter(isMatch))
      },
      effort: () => ONE_STEP,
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

function effortOfSequence(parts: Part[], length: number): Effort {
  let [ways, steps] = [1, 1]
  for (const part of parts) {
    const next = part.effort(length)
    steps += ways * next.steps
    ways *= next.ways
  }
  return {ways, steps}
}

function onlyForRegExp(effort: Part['effort']): Part {
  return {
    endsOf: () => {
      throw new Undecided()
    },
    effort,
  }
}

function sum(numbers: number[]): number {
  return numbers.reduce((sum, _) => sum + _, 0)
}
