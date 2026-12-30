/*
 * With the `validators` option, a file is code that runs, so a `tsType` from a stranger may not be more than a type.
 * After an error, TypeScript reads the rest of a type as a statement, and still prints that. So this has to refuse all
 * that TypeScript doesn't take, and all that src/syntax.ts may misread, such as a comment with a quote in it. It knows only the simple types that people write in a schema, since each other one is a
 * chance to get that wrong. This is no loss: such a type can have a name in another file.
 */

const SPACE = /[ \t\r\n]*/y
const TOKEN =
  /[A-Za-z_$][\w$]*|(?:0|[1-9]\d*)(?:\.\d+)?(?![\w$.])|"(?:[^"\\\r\n\u2028\u2029]|\\["'\\nrt/])*"|'(?:[^'\\\r\n\u2028\u2029]|\\["'\\nrt/])*'|=>|\.\.\.|[-|&?:.,;<>()[\]{}`]/y

/** Types that are a word and take nothing after it but `[]` */
const PLAIN = new Set(
  'any bigint boolean false never null number object string symbol this true undefined unknown void'.split(' '),
)

/** Words that are no name of a type: those of JavaScript and TypeScript, and those that start another kind of type */
const RESERVED = new Set(
  (
    'abstract accessor as asserts async await break case catch class const constructor continue debugger declare default ' +
    'delete do else enum export extends finally for from function get global if implements import in infer instanceof ' +
    'interface intrinsic is keyof let module namespace new of out override package private protected public readonly ' +
    'require return satisfies set static super switch throw try type typeof unique using var while with yield'
  ).split(' '),
)

/** Deeper types than this are refused: nobody writes one, and it could take long */
const MAX_DEPTH = 100

class NotAType extends Error {}

/** Whether text from a schema's `tsType` is one type that we know, and nothing else */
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
    if (this.next === 'new' || this.isFunction()) {
      this.take('new')
      this.parameters()
      this.assert(!this.isOnNewLine)
      this.expect('=>')
      this.type()
    } else {
      this.take('|')
      do {
        this.take('&')
        do {
          this.member()
        } while (this.take('&'))
      } while (this.take('|'))
    }
    this.depth--
  }

  private assert(condition: boolean): void {
    if (!condition) {
      throw new NotAType()
    }
  }

  private advance(): string {
    const token = this.next
    SPACE.lastIndex = this.at
    const space = SPACE.exec(this.text)![0]
    this.isOnNewLine = /[\r\n]/.test(space)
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
    this.assert(this.take(token))
  }

  private isWord(): boolean {
    return /^[A-Za-z_$]/.test(this.next)
  }

  private isString(): boolean {
    return /^["']/.test(this.next)
  }

  private name(): void {
    this.assert(this.isWord() && !RESERVED.has(this.next) && !PLAIN.has(this.next))
    this.advance()
  }

  /** A name, or one of several after dots */
  private path(): void {
    this.name()
    while (this.take('.')) {
      this.assert(!this.isOnNewLine)
      this.name()
    }
  }

  /** The name of a parameter or of an item. Unlike a type, it may be `string` */
  private label(): void {
    this.assert(this.isWord() && !RESERVED.has(this.next) && !/^(?:false|null|this|true|void)$/.test(this.next))
    this.advance()
  }

  /** Runs `read` without a change to where this is */
  private isAhead(read: () => boolean): boolean {
    const {at, next, isOnNewLine} = this
    try {
      return read()
    } catch (e) {
      if (!(e instanceof NotAType)) {
        throw e
      }
      return false
    } finally {
      Object.assign(this, {at, next, isOnNewLine})
    }
  }

  /** Whether what follows is `(a: A) => B`, and not a type in parentheses */
  private isFunction(): boolean {
    return (
      this.next === '(' &&
      this.isAhead(() => {
        this.advance()
        if (this.next === ')' || this.next === '...') {
          return true
        }
        this.assert(this.isWord())
        this.advance()
        this.take('?')
        return this.next === ':' || this.next === ',' || (this.take(')') && this.next === '=>')
      })
    )
  }

  private parameters(): void {
    this.expect('(')
    this.list(')', () => {
      const isRest = this.take('...')
      this.label()
      if (!isRest) {
        this.take('?')
      }
      if (this.take(':')) {
        this.type()
      }
      this.assert(!isRest || this.next === ')')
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

  /** One that `|` and `&` take */
  private member(): void {
    while (this.next === 'keyof' || this.next === 'readonly') {
      this.advance()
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
    if (this.take('(')) {
      this.type()
      this.expect(')')
    } else if (this.take('[')) {
      this.list(']', () => this.tupleItem())
    } else if (this.take('{')) {
      this.members()
    } else if (this.next === '`') {
      this.template()
    } else if (this.isString() || /^\d/.test(this.next) || PLAIN.has(this.next)) {
      this.advance()
    } else if (this.take('-')) {
      this.assert(/^\d/.test(this.next))
      this.advance()
    } else if (this.take('typeof')) {
      this.path()
    } else {
      if (this.take('import')) {
        this.expect('(')
        // (if this were ever to run, it could still get no code from elsewhere)
        this.assert(this.isString() && /^["'][\w.@/-]*["']$/.test(this.next) && !/^["']\/|\/\//.test(this.next))
        this.advance()
        this.expect(')')
        this.expect('.')
        this.assert(!this.isOnNewLine)
      }
      this.path()
      if (!this.isOnNewLine && this.take('<')) {
        this.assert(this.next !== '>')
        this.list('>', () => {
          this.type()
          this.assert(this.next !== ',' || this.isAhead(() => this.take(',') && this.next !== '>'))
        })
      }
    }
  }

  private tupleItem(): void {
    const isRest = this.take('...')
    const isNamed = this.isAhead(() => {
      this.label()
      this.take('?')
      return this.next === ':'
    })
    if (isNamed) {
      this.label()
      const isOptional = this.take('?')
      this.assert(!isRest || !isOptional)
      this.expect(':')
      this.type()
    } else {
      this.type()
      if (!isRest && !this.isOnNewLine) {
        this.take('?')
      }
    }
  }

  /** What is in an object type, after its `{` */
  private members(): void {
    if (this.isAhead(() => this.take('[') && (this.label(), this.next === 'in'))) {
      // `{[K in Keys]: Value}`, which has nothing beside it
      this.advance()
      this.label()
      this.advance()
      this.type()
      this.expect(']')
      this.take('?')
      this.expect(':')
      this.type()
      this.take(';')
      this.expect('}')
      return
    }
    while (!this.take('}')) {
      this.property()
      if (this.next !== '}' && !this.take(';') && !this.take(',')) {
        this.assert(this.isOnNewLine)
      }
    }
  }

  private property(): void {
    if (this.next === 'readonly' && this.isAhead(() => (this.advance(), !/^[?:(]$/.test(this.next)))) {
      this.advance()
      this.assert(!this.isOnNewLine)
    }
    if (this.take('[')) {
      this.label()
      this.expect(':')
      this.type()
      this.expect(']')
      this.expect(':')
      this.type()
      return
    }
    this.assert(this.isWord() || this.isString() || /^\d/.test(this.next))
    this.advance()
    this.assert(!this.isOnNewLine)
    this.take('?')
    this.assert(!this.isOnNewLine)
    if (this.next === '(') {
      this.parameters()
      this.assert(!this.isOnNewLine)
    }
    this.expect(':')
    this.type()
  }

  private template(): void {
    // (`next` is the first backtick. What follows is no token, so this reads the text itself)
    let at = this.at
    for (;;) {
      if (at >= this.text.length) {
        throw new NotAType()
      }
      if (this.text[at] === '\\') {
        this.assert(/[`$\\nrt]/.test(this.text[at + 1] ?? ''))
        at += 2
      } else if (this.text.startsWith('${', at)) {
        this.at = at + 2
        this.advance()
        this.type()
        this.assert(this.next === '}')
        at = this.at
      } else if (this.text[at] === '`') {
        this.at = at + 1
        this.advance()
        return
      } else {
        this.assert(!/["'/*]/.test(this.text[at]))
        at++
      }
    }
  }
}
