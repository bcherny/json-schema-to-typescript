/*
 * With the `validators` option, a file is code that runs, so a `tsType` from a stranger may not be more than a type.
 * This reads TypeScript's types, and takes nothing else: neither a statement, nor what TypeScript would read as one after
 * an error. What it doesn't know is refused too, which is no loss: such a type can have a name in another file.
 */

const NEWLINE = /[\n\r\u2028\u2029]/
const SPACE = /(?:\s|\/\/[^\n\r\u2028\u2029]*|\/\*[^]*?\*\/)*/y
const TOKEN =
  /[\p{L}\p{Nl}$_][\p{L}\p{N}\p{Mn}\p{Mc}\p{Pc}$]*|\d+(?:\.\d+)?(?:[eE][+-]?\d+)?n?(?![\p{L}\p{N}$_.])|"(?:[^"\\\n\r\u2028\u2029]|\\[^\n\r\u2028\u2029])*"|'(?:[^'\\\n\r\u2028\u2029]|\\[^\n\r\u2028\u2029])*'|=>|\.\.\.|[-+|&?:.,;<>()[\]{}=`]/uy

/** Words that are no name of a type, and start a statement or an expression instead */
const RESERVED = new Set(
  (
    'await break case catch class const continue debugger default delete do else enum export extends finally for function ' +
    'if implements import in instanceof interface let new package private protected public return static super switch ' +
    'throw try typeof var while with yield extends keyof readonly unique infer asserts is'
  ).split(' '),
)

/** Types that are a word and take nothing after it */
const PLAIN = new Set(['false', 'null', 'this', 'true', 'void'])

/** Deeper types than this are refused: nobody writes one, and it could take long */
const MAX_DEPTH = 100

class NotAType extends Error {}

/** Whether text from a schema's `tsType` is one type and nothing else */
export function isOneType(text: string): boolean {
  try {
    const reader = new TypeReader(text)
    reader.type()
    return reader.isAtEnd()
  } catch (e) {
    if (e instanceof NotAType) {
      return false
    }
    throw e
  }
}

class TypeReader {
  private at = 0
  /** The next token, or '' at the end */
  private next = ''
  /** Whether that is on another line than the token before it */
  private isOnNewLine = false
  private depth = 0

  constructor(private readonly text: string) {
    this.advance()
  }

  isAtEnd(): boolean {
    return this.next === ''
  }

  type(): void {
    if (++this.depth > MAX_DEPTH) {
      throw new NotAType()
    }
    if (this.isFunction()) {
      this.function()
    } else {
      this.union()
      if (!this.isOnNewLine && this.take('extends')) {
        this.union()
        this.expect('?')
        this.type()
        this.expect(':')
        this.type()
      }
    }
    this.depth--
  }

  private advance(): string {
    const token = this.next
    SPACE.lastIndex = this.at
    const space = SPACE.exec(this.text)![0]
    this.isOnNewLine = NEWLINE.test(space)
    this.at += space.length
    if (this.at === this.text.length) {
      this.next = ''
      return token
    }
    TOKEN.lastIndex = this.at
    const match = TOKEN.exec(this.text)
    if (!match) {
      throw new NotAType()
    }
    this.next = match[0]
    this.at += this.next.length
    return token
  }

  private take(token: string): boolean {
    if (this.next !== token) {
      return false
    }
    this.advance()
    return true
  }

  private expect(token: string): void {
    if (!this.take(token)) {
      throw new NotAType()
    }
  }

  private isWord(): boolean {
    return /^[\p{L}\p{Nl}$_]/u.test(this.next)
  }

  private word(): string {
    if (!this.isWord()) {
      throw new NotAType()
    }
    return this.advance()
  }

  private name(): void {
    if (RESERVED.has(this.next) || PLAIN.has(this.next)) {
      throw new NotAType()
    }
    this.word()
  }

  /** Does what `read` does if that works, and nothing otherwise */
  private attempt(read: () => void): boolean {
    const {at, next, isOnNewLine, depth} = this
    try {
      read()
      return true
    } catch (e) {
      if (!(e instanceof NotAType)) {
        throw e
      }
      Object.assign(this, {at, next, isOnNewLine, depth})
      return false
    }
  }

  /** Without a change to where this is */
  private isAhead(read: () => boolean): boolean {
    const {at, next, isOnNewLine, depth} = this
    try {
      return read()
    } catch (e) {
      if (!(e instanceof NotAType)) {
        throw e
      }
      return false
    } finally {
      Object.assign(this, {at, next, isOnNewLine, depth})
    }
  }

  private isFunction(): boolean {
    return (
      this.next === '<' ||
      this.next === 'new' ||
      this.next === 'abstract' ||
      (this.next === '(' &&
        this.isAhead(() => {
          this.advance()
          if (this.next === ')' || this.next === '...') {
            return true
          }
          this.word()
          if (this.next === ':' || this.next === ',') {
            return true
          }
          if (this.take('?')) {
            return [':', ',', ')'].includes(this.next)
          }
          return this.take(')') && this.next === '=>'
        }))
    )
  }

  private function(): void {
    if (this.take('abstract')) {
      if (this.next !== 'new') {
        throw new NotAType()
      }
    }
    this.take('new')
    this.typeParameters()
    this.parameters()
    if (this.isOnNewLine) {
      throw new NotAType()
    }
    this.expect('=>')
    this.returnType()
  }

  private returnType(): void {
    const isPredicate = this.attempt(() => {
      const isAssertion = this.take('asserts')
      if (isAssertion && this.isOnNewLine) {
        throw new NotAType()
      }
      if (!this.take('this')) {
        this.name()
      }
      if (isAssertion && this.next !== 'is') {
        return
      }
      if (this.isOnNewLine) {
        throw new NotAType()
      }
      this.expect('is')
      this.type()
    })
    if (!isPredicate) {
      this.type()
    }
  }

  private typeParameters(): void {
    if (this.take('<')) {
      this.list('>', () => {
        this.name()
        if (this.take('extends')) {
          this.type()
        }
        if (this.take('=')) {
          this.type()
        }
      })
    }
  }

  private parameters(): void {
    this.expect('(')
    this.list(')', () => {
      this.take('...')
      if (!this.take('this')) {
        this.name()
      }
      this.take('?')
      if (this.take(':')) {
        this.type()
      }
    })
  }

  private list(end: string, read: () => void): void {
    while (!this.take(end)) {
      read()
      if (this.next !== end) {
        this.expect(',')
      }
    }
  }

  private union(): void {
    this.take('|')
    this.take('&')
    do {
      this.member()
    } while (this.take('|') || this.take('&'))
  }

  /** One that `|` and `&` take */
  private member(): void {
    if (this.take('infer')) {
      this.name()
      return
    }
    if (this.take('unique')) {
      this.expect('symbol')
      return
    }
    if (this.take('keyof') || this.take('readonly')) {
      if (++this.depth > MAX_DEPTH) {
        throw new NotAType()
      }
      this.member()
      this.depth--
      return
    }
    this.primary()
    while (!this.isOnNewLine && this.take('[')) {
      if (!this.take(']')) {
        this.type()
        this.expect(']')
      }
    }
  }

  private primary(): void {
    const {next} = this
    if (next === '(') {
      this.advance()
      this.type()
      this.expect(')')
    } else if (next === '[') {
      this.advance()
      this.list(']', () => this.tupleItem())
    } else if (next === '{') {
      this.advance()
      this.members()
    } else if (next === '`') {
      this.template()
    } else if (/^["'\d]/.test(next) || PLAIN.has(next)) {
      this.advance()
    } else if (next === '-') {
      this.advance()
      if (!/^\d/.test(this.next)) {
        throw new NotAType()
      }
      this.advance()
    } else if (next === 'typeof') {
      this.advance()
      if (this.next === 'import') {
        this.import()
      } else {
        this.path()
      }
    } else if (next === 'import') {
      this.import()
    } else {
      this.path()
    }
  }

  private import(): void {
    this.expect('import')
    this.expect('(')
    if (!/^["']/.test(this.next)) {
      throw new NotAType()
    }
    this.advance()
    this.expect(')')
    if (this.take('.')) {
      this.path(true)
    } else {
      this.typeArguments()
    }
  }

  private path(isMember = false): void {
    if (isMember) {
      this.word()
    } else {
      this.name()
    }
    while (this.take('.')) {
      this.word()
    }
    this.typeArguments()
  }

  private typeArguments(): void {
    if (!this.isOnNewLine && this.take('<')) {
      if (this.next === '>') {
        throw new NotAType()
      }
      this.list('>', () => this.type())
    }
  }

  private tupleItem(): void {
    this.take('...')
    const isNamed = this.isAhead(() => {
      this.word()
      this.take('?')
      return this.next === ':'
    })
    if (isNamed) {
      this.name()
      this.take('?')
      this.expect(':')
    }
    this.type()
    if (!this.isOnNewLine) {
      this.take('?')
    }
  }

  /** What is in an object type, after its `{` */
  private members(): void {
    while (!this.take('}')) {
      this.objectMember()
      if (this.next !== '}' && !this.take(';') && !this.take(',') && !this.isOnNewLine) {
        throw new NotAType()
      }
    }
  }

  private objectMember(): void {
    const isSigned = this.sign()
    const isModifier = this.isAhead(() => {
      this.expect('readonly')
      return !this.isOnNewLine && (this.isWord() || /^["'\d[]/.test(this.next))
    })
    if (isModifier) {
      this.advance()
    }
    if (isSigned && this.next !== '[') {
      throw new NotAType()
    }
    let isIndexed = false
    let isMapped = false
    if (this.take('[')) {
      const kind = this.key()
      isMapped = kind === 'in'
      isIndexed = kind !== undefined
      this.expect(']')
      if (isMapped) {
        this.sign()
      }
    } else if (this.isWord() || /^["'\d]/.test(this.next)) {
      this.advance()
    } else if (this.next !== '(' && this.next !== '<') {
      throw new NotAType()
    }
    if (isMapped || !isIndexed) {
      this.take('?')
    }
    if (!isIndexed && (this.next === '(' || this.next === '<')) {
      this.typeParameters()
      this.parameters()
      if (this.take(':')) {
        this.returnType()
      }
    } else if (this.take(':')) {
      this.type()
    } else if (!/^[;,}]$/.test(this.next)) {
      throw new NotAType() // (such as `get a(): string`)
    }
  }

  /** (of a mapped type: `-readonly`, `-?`) */
  private sign(): boolean {
    if (!/^[-+]$/.test(this.next)) {
      return false
    }
    this.advance()
    if (this.next !== 'readonly' && this.next !== '?') {
      throw new NotAType()
    }
    return true
  }

  /** `key: string` or `K in Keys as Other`. Otherwise undefined, for `Symbol.iterator` */
  private key(): ':' | 'in' | undefined {
    this.name()
    if (this.take(':')) {
      this.type()
      return ':'
    }
    if (this.take('in')) {
      this.type()
      if (this.take('as')) {
        this.type()
      }
      return 'in'
    }
    while (this.take('.')) {
      this.word()
    }
    return undefined
  }

  private template(): void {
    // (`next` is the first backtick. What follows is no token, so this reads the text itself)
    let at = this.text.lastIndexOf('`', this.at - 1) + 1
    for (;;) {
      if (at >= this.text.length) {
        throw new NotAType()
      }
      if (this.text[at] === '\\') {
        at += 2
      } else if (this.text.startsWith('${', at)) {
        this.at = at + 2
        this.advance()
        this.type()
        if (this.next !== '}') {
          throw new NotAType()
        }
        at = this.at
      } else if (this.text[at++] === '`') {
        this.at = at
        this.advance()
        return
      }
    }
  }
}
