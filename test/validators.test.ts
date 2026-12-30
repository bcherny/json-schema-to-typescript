import {describe, expect, test} from 'bun:test'
import {mkdtempSync, rmSync, writeFileSync} from 'fs'
import {tmpdir} from 'os'
import {join} from 'path'
import {format} from 'prettier'
import ts from 'typescript'
import {compile, compileFiles, compileFromFile, compileToOneFile, JSONSchema, Options} from '../src'
import {isOneType} from '../src/typeText'
import {hasOnly} from './e2eCases'
import {loadValidators} from './loadValidators'

const suite = hasOnly() ? describe.skip : describe

/*
 * What a valid value is, for every keyword, is tested with the official suite (conformance/validators.js) and by
 * comparing with Ajv (fuzz/validators.js). Here is the rest.
 */

interface Issue {
  message: string
  path: (string | number)[]
}

interface Validator {
  is(value: unknown): boolean
  parse(value: unknown): unknown
  errors(value: unknown): Issue[]
  '~standard': {version: number; vendor: string; validate(value: unknown): unknown}
}

const generate = (schema: JSONSchema | object, options: Partial<Options> = {}) =>
  compile(schema as JSONSchema, 'Root', {bannerComment: '', ...options, validators: true})

const validatorsOf = async (schema: object, options?: Partial<Options>): Promise<Record<string, Validator>> =>
  loadValidators(await generate(schema, options))

const rootOf = async (schema: object, options?: Partial<Options>) =>
  Object.values(await validatorsOf(schema, options))[0]

const PERSON = {
  title: 'Person',
  type: 'object',
  properties: {
    name: {type: 'string', minLength: 1},
    address: {$ref: '#/definitions/Address'},
    pet: {
      oneOf: ['cat', 'dog'].map(kind => ({
        type: 'object',
        properties: {kind: {const: kind}, name: {type: 'string'}},
        required: ['kind', 'name'],
      })),
    },
    tags: {type: 'array', items: {type: 'string'}, uniqueItems: true},
  },
  required: ['name'],
  additionalProperties: false,
  definitions: {
    Address: {type: 'object', properties: {city: {type: 'string'}}, required: ['city']},
  },
}

suite('validators', () => {
  test('are values with the names of the types', async () => {
    const {Person, Address, ...others} = await validatorsOf(PERSON)
    expect(others).toEqual({})
    const ada = {name: 'Ada', address: {city: 'London'}}
    expect(Person.is(ada)).toBe(true)
    expect(Person.is({name: ''})).toBe(false)
    expect(Person.parse(ada)).toBe(ada)
    expect(Person.errors(ada)).toEqual([])
    expect(Address.is(ada)).toBe(false)
    expect(Address.is(ada.address)).toBe(true)
  })

  test('say all that is wrong, and where', async () => {
    const {Person} = await validatorsOf(PERSON)
    const wrong = {
      name: '',
      address: {},
      pet: {kind: 'cat', name: 1},
      tags: ['a', 2, 'a'],
      'not known': true,
    }
    expect(Person.errors(wrong)).toEqual([
      {message: 'must have at least 1 character', path: ['name']},
      {message: 'is required', path: ['address', 'city']},
      {message: 'must be a string', path: ['pet', 'name']},
      {message: 'must be a string', path: ['tags', 1]},
      {message: 'must not have the same item twice', path: ['tags']},
      {message: 'is not allowed', path: ['not known']},
    ])
    expect(() => Person.parse(wrong)).toThrow(
      [
        'Not a valid Person:',
        '- name must have at least 1 character',
        '- address.city is required',
        '- pet.name must be a string',
        '- tags[1] must be a string',
        '- tags must not have the same item twice',
        '- ["not known"] is not allowed',
      ].join('\n'),
    )
    expect(() => Person.parse(null)).toThrow('Not a valid Person: The value must be an object')
    try {
      Person.parse({})
      expect.unreachable()
    } catch (e: any) {
      expect(e).toBeInstanceOf(Error)
      expect(e.name).toBe('ValidationError')
      expect(e.issues).toEqual([{message: 'is required', path: ['name']}])
    }
  })

  test('name a key that is not allowed also if another is missing', async () => {
    const {Person} = await validatorsOf(PERSON)
    expect(Person.errors({nmae: 'Ada'}).map(_ => _.path)).toEqual([['name'], ['nmae']])
  })

  test('list no more than 20 errors in a message', async () => {
    const root = await rootOf({type: 'array', items: {type: 'string'}})
    expect(root.errors(Array(50).fill(1))).toHaveLength(50)
    expect(() => root.parse(Array(50).fill(1))).toThrow(/\n- \[19\] must be a string\n- and 30 more$/)
  })

  test('explain a union by the member that a value was most likely meant for', async () => {
    const root = await rootOf({
      anyOf: [
        {type: 'object', properties: {size: {type: 'number'}}, required: ['size']},
        {type: 'object', properties: {name: {type: 'string'}, age: {type: 'number'}}, required: ['name', 'age']},
        {type: 'string'},
      ],
    })
    expect(root.errors({size: 'L'})).toEqual([{message: 'must be a number', path: ['size']}])
    expect(root.errors(true)).toEqual([{message: 'matches none of the allowed forms', path: []}])
  })

  test('are Standard Schemas', async () => {
    const {Person} = await validatorsOf(PERSON)
    const {version, vendor, validate} = Person['~standard']
    expect({version, vendor}).toEqual({version: 1, vendor: 'json-schema-to-typescript'})
    expect(validate({name: 'Ada'})).toEqual({value: {name: 'Ada'}})
    expect(validate({})).toEqual({issues: [{message: 'is required', path: ['name']}]})
  })

  test('take keys that every object inherits for what they are', async () => {
    const root = await rootOf(
      JSON.parse('{"type": "object", "properties": {"__proto__": {"type": "string"}}, "required": ["constructor"]}'),
    )
    expect(root.is({})).toBe(false)
    expect(root.is(JSON.parse('{"constructor": 1}'))).toBe(true)
    expect(root.is(JSON.parse('{"constructor": 1, "__proto__": 1}'))).toBe(false)
    expect((await rootOf({const: JSON.parse('{"__proto__": 1}')})).is({})).toBe(false)
  })

  test('are exact about decimals, characters and required keys', async () => {
    const price = await rootOf({multipleOf: 0.01})
    expect([19.99, 0.3, 1e300, 0].map(price.is)).toEqual([true, true, true, true])
    expect([19.999, 1e-300].map(price.is)).toEqual([false, false])
    const short = await rootOf({maxLength: 2, minLength: 2})
    expect(['😀😀', 'ab', '😀', 'abc'].map(short.is)).toEqual([true, true, false, false])
    // https://json-schema.org/draft/2020-12/json-schema-validation#section-6.5.3 (Ajv 8 accepts any object)
    expect((await rootOf({required: ['']})).is({})).toBe(false)
  })

  test('check objects with many properties', async () => {
    const names = Array.from({length: 130}, (_, i) => `p${i}`)
    const properties = Object.fromEntries(names.map(_ => [_, {type: 'number'}]))
    const root = await rootOf({type: 'object', properties, required: ['p7', 'p120'], additionalProperties: false})
    expect(root.is({p7: 1, p120: 1, p60: 1})).toBe(true)
    expect(root.errors({p7: 'a', p60: 'b', p200: 1}).map(_ => _.path)).toEqual([['p7'], ['p60'], ['p120'], ['p200']])
  })

  test('follow recursive schemas', async () => {
    const root = await rootOf({
      type: 'object',
      properties: {value: {type: 'number'}, next: {$ref: '#'}},
      required: ['value'],
    })
    expect(root.is({value: 1, next: {value: 2, next: {value: 3}}})).toBe(true)
    expect(root.errors({value: 1, next: {value: 2, next: {}}})).toEqual([
      {message: 'is required', path: ['next', 'next', 'value']},
    ])
  })

  test('reject a schema that would check the same value forever', () =>
    expect(generate({properties: {a: {anyOf: [{type: 'string'}, {not: {$ref: '#/properties/a'}}]}}})).rejects.toThrow(
      'The schema at "#/properties/a/anyOf/1" refers to itself for the same value',
    ))

  test('come with types from other files', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'validators-'))
    try {
      const write = (name: string, schema: object) => writeFileSync(join(directory, name), JSON.stringify(schema))
      write('pet.json', {title: 'Pet', type: 'object', properties: {age: {type: 'integer'}}})
      write('owner.json', {title: 'Owner', type: 'object', properties: {pet: {$ref: 'pet.json'}}})
      const {Owner, Pet} = loadValidators(await compileFromFile(join(directory, 'owner.json'), {validators: true}))
      expect(Owner.is({pet: {age: 1}})).toBe(true)
      expect(Owner.errors({pet: {age: 1.5}})).toEqual([{message: 'must be an integer', path: ['pet', 'age']}])
      expect(Pet.is({age: 1.5})).toBe(false)
    } finally {
      rmSync(directory, {recursive: true})
    }
  })

  test('need a file for each schema', async () => {
    const files = [{filename: 'a.json', outputPath: 'a.ts'}]
    await expect((async () => compileFiles(files, {validators: true}))()).rejects.toThrow('a file of its own')
    await expect(compileToOneFile(['a.json', 'b.json'], {validators: true})).rejects.toThrow('a file of its own')
  })

  test('are not there without the option', async () =>
    expect(await compile(PERSON as JSONSchema, 'Root')).not.toContain('const'))
})

suite('the code of validators', () => {
  const SCHEMAS: Record<string, object> = {
    PERSON,
    unions: {
      anyOf: [
        {type: 'string', pattern: '^a'},
        {type: 'object', properties: {a: {type: 'number'}}},
        {$ref: '#/$defs/B'},
      ],
      $defs: {B: {type: 'array', prefixItems: [{multipleOf: 0.1}], items: {enum: [{a: 1}]}, uniqueItems: true}},
    },
    unevaluated: {
      type: 'object',
      anyOf: [{properties: {a: {type: 'string'}}}, {properties: {b: true}}],
      unevaluatedProperties: false,
    },
    // Types with the names that the code would use
    names: {
      type: 'object',
      properties: Object.fromEntries(
        ['Error', 'Validator', 'Issue', 'Object', 'Set', 'Array', 'Number'].map(title => [
          title,
          {title, type: 'object', properties: {a: {multipleOf: 0.5}, b: {type: 'array', uniqueItems: true}}},
        ]),
      ),
    },
    anything: {},
    nothing: {not: {}},
  }

  test('has no type errors in a strict project', async () => {
    // (TypeScript has forward slashes on Windows too)
    const pathOf = (name: string) => join(process.cwd(), name).replace(/\\/g, '/')
    const files = new Map<string, string>()
    for (const [name, schema] of Object.entries(SCHEMAS)) {
      files.set(pathOf(`${name}.ts`), await generate(schema))
    }
    files.set(
      pathOf('use.ts'),
      `import {Person} from './PERSON.js'
export const name: string = Person.parse(null).name
export function use(value: unknown): string | undefined {
  return Person.is(value) ? value.address?.city : undefined
}`,
    )
    const options: ts.CompilerOptions = {
      declaration: true,
      isolatedDeclarations: true,
      isolatedModules: true,
      lib: ['lib.es2020.d.ts'],
      module: ts.ModuleKind.NodeNext,
      noEmit: true,
      noImplicitReturns: true,
      noUncheckedIndexedAccess: true,
      noUnusedLocals: true,
      noUnusedParameters: true,
      strict: true,
      target: ts.ScriptTarget.ES2020,
      types: [],
      verbatimModuleSyntax: false,
    }
    const host = ts.createCompilerHost(options)
    const {fileExists, readFile} = host
    host.fileExists = _ => files.has(_) || fileExists(_)
    host.readFile = _ => files.get(_) ?? readFile(_)
    const program = ts.createProgram([...files.keys()], options, host)
    expect(ts.getPreEmitDiagnostics(program).map(_ => ts.flattenDiagnosticMessageText(_.messageText, '\n'))).toEqual([])
  })

  test('works whatever the types are called', async () => {
    const validators = await validatorsOf(SCHEMAS.names)
    expect(Object.keys(validators)).toHaveLength(8)
    for (const validator of Object.values(validators).slice(1)) {
      expect(validator.is({a: 1.5, b: [1, 2]})).toBe(true)
      expect(validator.errors({a: 1.2, b: [1, 1]})).toHaveLength(2)
    }
  })

  test('is as Prettier wants it', async () => {
    for (const schema of Object.values(SCHEMAS)) {
      for (const semi of [true, false]) {
        const style = {semi, singleQuote: true, tabWidth: 4}
        const code = await generate(schema, {style})
        const options = {bracketSpacing: false, printWidth: 120, trailingComma: 'none', ...style} as const
        expect(await format(code, {parser: 'typescript', ...options})).toBe(code)
      }
    }
  })
})

/** Which values are valid */
const valid = async (schema: object, values: unknown[], options?: Partial<Options>) => {
  const validator = await rootOf(schema, options)
  values.forEach(_ => expect(validator.errors(_).length === 0).toBe(validator.is(_)))
  return values.filter(validator.is)
}

// (the official suite has no tests for these)
suite('keywords as older drafts and OpenAPI have them', () => {
  test('nullable allows null, whatever is beside it', async () => {
    const values = [null, 'a', 'b', {}, 1]
    expect(await valid({type: 'string', enum: ['a'], nullable: true}, values)).toEqual([null, 'a'])
    expect(await valid({allOf: [{type: 'string'}], nullable: true}, values)).toEqual([null, 'a', 'b'])
    expect(await valid({$ref: '#/definitions/A', nullable: true, definitions: {A: {type: 'object'}}}, values)).toEqual([
      null,
      {},
    ])
    expect(await valid({anyOf: [{const: 'a', nullable: true}, {type: 'number'}]}, values)).toEqual([null, 'a', 1])
    const tagged = {
      oneOf: ['a', 'b'].map(_ => ({
        type: 'object',
        nullable: _ === 'a',
        properties: {kind: {const: _, nullable: _ === 'b'}},
        required: ['kind'],
      })),
    }
    const kinds = [null, {kind: 'a'}, {kind: 'b'}, {kind: null}, {kind: 'c'}]
    expect(await valid(tagged, kinds)).toEqual(kinds.slice(0, 4))
  })

  test('extends is like allOf', async () => {
    const [A, B] = ['a', 'b'].map(_ => ({type: 'object', properties: {[_]: {type: 'string'}}, required: [_]}))
    const values = [{a: ''}, {b: ''}, {a: '', b: ''}, {a: '', b: 1}]
    expect(await valid({extends: A}, values)).toEqual([{a: ''}, {a: '', b: ''}, {a: '', b: 1}])
    expect(await valid({extends: [A, {$ref: '#/definitions/B'}], definitions: {B}}, values)).toEqual([{a: '', b: ''}])
  })

  test('required: true in a property makes it required', async () => {
    const schema = {
      type: 'object',
      properties: {a: {type: 'string', required: true}, b: {$ref: '#/definitions/B'}, c: {}},
      definitions: {B: {type: 'number', required: true}},
    }
    expect(await valid(schema, [{}, {a: ''}, {a: '', b: 1}])).toEqual([{a: '', b: 1}])
  })

  test('a $ref can stand for a list or a map', async () => {
    const lists = {
      names: ['a', 'b'],
      schemas: [{type: 'string'}, {type: 'number'}],
      map: {a: {type: 'string'}, b: {type: 'number'}},
    }
    const refTo = (name: keyof typeof lists) => ({$ref: `#/lists/${name}`})
    expect(await valid({enum: refTo('names'), lists}, ['a', 'b', 'c'])).toEqual(['a', 'b'])
    expect(await valid({anyOf: refTo('schemas'), lists}, ['a', 1, null])).toEqual(['a', 1])
    expect(await valid({type: 'object', properties: refTo('map'), lists}, [{a: ''}, {a: 1}])).toEqual([{a: ''}])
    expect(await valid({type: 'object', required: refTo('names'), lists}, [{a: 1}, {a: 1, b: 1}])).toEqual([
      {a: 1, b: 1},
    ])
    expect(await valid({type: 'array', items: refTo('schemas'), lists}, [[1], ['a', 1]])).toEqual([['a', 1]])
  })
})

suite('patterns', () => {
  test('mean what they do with the u flag, also with escapes that need it off', async () => {
    const values = ['é-', 'p{L}-', 'a']
    expect(await valid({pattern: '^\\p{L}\\-$'}, values)).toEqual(['é-'])
    expect(await valid({pattern: '^[\\p{L}\\-\\"]+$'}, values)).toEqual(['é-', 'a'])
    expect(await valid({pattern: '^\\w\\-$'}, ['a-', 'a'])).toEqual(['a-'])
    await expect(rootOf({pattern: '\\p{Nothing}'})).rejects.toThrow('is not a regular expression')
  })
})

suite('large unions', () => {
  const many = Array.from({length: 120}, (_, i) => i)

  test('of literals', async () => {
    const values = [0, 119, 120, '0']
    expect(await valid({anyOf: many.map(_ => ({const: _}))}, values)).toEqual([0, 119])
    expect(await valid({oneOf: [...many, 0].map(_ => ({const: _}))}, values)).toEqual([119])
  })

  test('of objects', async () => {
    const members = many.map(_ => ({type: 'object', properties: {[`p${_}`]: {type: 'string'}}, required: [`p${_}`]}))
    const values = [{p0: ''}, {p0: '', p1: ''}, {p0: 1}, {p119: ''}, {}]
    expect(await valid({anyOf: members}, values)).toEqual([{p0: ''}, {p0: '', p1: ''}, {p119: ''}])
    expect(await valid({oneOf: members}, values)).toEqual([{p0: ''}, {p119: ''}])
    const $schema = 'https://json-schema.org/draft/2020-12/schema'
    const closed = {$schema, anyOf: members, unevaluatedProperties: false}
    expect(await valid(closed, [...values, {p0: '', x: 1}])).toEqual([{p0: ''}, {p0: '', p1: ''}, {p119: ''}])
  })

  test('with a tag', async () => {
    const members = many.map(_ => ({
      type: 'object',
      properties: {kind: {const: _}, value: {type: _ % 2 ? 'string' : 'number'}},
      required: ['kind', 'value'],
    }))
    const values = [
      {kind: 0, value: 1},
      {kind: 1, value: 1},
      {kind: 119, value: ''},
      {kind: 120, value: 1},
    ]
    expect(await valid({oneOf: members}, values)).toEqual([values[0], values[2]])
  })
})

suite('which types get a validator', () => {
  test('one with equal schemas in several places, but none with different ones', async () => {
    const refs = (A: object, B: object) => ({
      type: 'object',
      properties: {a: {$ref: '#/definitions/A'}, b: {$ref: '#/definitions/B'}},
      definitions: {A: {title: 'Thing', ...A}, B: {title: 'Thing', ...B}},
    })
    const thing = {type: 'object', properties: {title: {type: 'string', pattern: '^a'}}}
    const same = await validatorsOf(refs({...thing, description: 'One'}, thing))
    expect(same.Thing?.is({title: 'b'})).toBe(false)
    const other = {type: 'object', properties: {title: {type: 'string', pattern: '^b'}}}
    const code = await generate(refs(thing, other))
    expect(code).toMatch(/validator\("Thing1?"|\/\/ No validator for Thing: /)
  })

  test('an enum has none, and the file says why', async () => {
    expect(await generate({title: 'Color', enum: ['r', 'g'], tsEnumNames: ['Red', 'Green']})).toContain(
      '// No validator for Color: an enum is a value already, so the name is taken',
    )
  })

  test('names of our own give way to those that the file has', async () => {
    const code = await generate(
      {type: 'object', properties: {a: {tsType: 'Issue'}}},
      {bannerComment: "import type {Issue} from './issue'"},
    )
    expect(code).toContain('interface Issue1 {')
    expect(code).not.toContain('interface Issue {')
  })

  test('in a schema with dynamic references, each means what it does from the root', async () => {
    const schema = {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      $id: 'https://example.com/root',
      title: 'Root',
      type: 'object',
      properties: {list: {$ref: 'list'}},
      $defs: {
        item: {$dynamicAnchor: 'item', type: 'string'},
        list: {
          $id: 'list',
          title: 'List',
          type: 'object',
          properties: {items: {type: 'array', items: {$dynamicRef: '#item'}}},
          $defs: {item: {$dynamicAnchor: 'item'}},
        },
      },
    }
    const {List, Root} = await validatorsOf(schema)
    expect(Root.is({list: {items: [1]}})).toBe(false)
    expect(List.is({items: [1]})).toBe(false)
    expect(List.is({items: ['a']})).toBe(true)
  })
})

// Schemas may come from strangers, so nothing in one may end up as code
suite('a hostile schema', () => {
  const EVIL = [
    '"); globalThis.pwned = 1; ("',
    "'); globalThis.pwned = 1; ('",
    '`${(globalThis.pwned = 1)}`',
    '*/ globalThis.pwned = 1; /*',
    '\n globalThis.pwned = 1 //',
    '\u2028globalThis.pwned = 1 //',
    '\\"); globalThis.pwned = 1; (\\"',
    '1; globalThis.pwned = 1',
    ')||(globalThis.pwned = 1)||(',
    '</script><script>globalThis.pwned = 1</script>',
    "$&$`$'",
    '__proto__',
    '\ud800',
  ]
  const PLACES: Record<string, (text: string) => object> = {
    title: _ => ({title: _, type: 'object'}),
    description: _ => ({description: _, default: _, $comment: _, examples: [_]}),
    $id: _ => ({$id: _, type: 'object'}),
    'a property': _ => ({
      type: 'object',
      properties: {[_]: {type: 'string'}},
      required: [_],
      additionalProperties: false,
    }),
    'an optional property': _ => ({properties: {[_]: {title: _, type: 'object', required: [_]}}}),
    'one of many properties': _ => ({
      properties: Object.fromEntries(Array.from({length: 60}, (__, i) => [_ + i, {const: _}])),
      additionalProperties: {type: 'number'},
    }),
    enum: _ => ({enum: [_, 1, {[_]: [_]}]}),
    'a long enum': _ => ({enum: [_, ...'abcdefghijk']}),
    const: _ => ({const: _}),
    pattern: _ => ({pattern: _.replace(/[()[\]{}*+?|\\]/g, '.')}),
    patternProperties: _ => ({patternProperties: {[_.replace(/[()[\]{}*+?|\\]/g, '.')]: {const: _}}}),
    'a tag': _ => ({oneOf: [1, 2].map(i => ({type: 'object', properties: {[_]: {const: _ + i}}, required: [_]}))}),
    dependencies: _ => ({dependencies: {[_]: [_], a: {required: [_]}}}),
    unevaluatedProperties: _ => ({properties: {[_]: {}}, unevaluatedProperties: false}),
    ...Object.fromEntries(
      ['minimum', 'multipleOf', 'maxLength', 'minItems', 'maxProperties', 'minContains', 'maxContains'].map(key => [
        key,
        (_: string) => ({contains: {}, [key]: _}),
      ]),
    ),
  }

  test.each(Object.keys(PLACES))('gets no code in through %s', async place => {
    for (const text of EVIL) {
      let code
      try {
        code = await generate(PLACES[place](text))
      } catch {
        continue // (most of these are mistakes)
      }
      // (a page may have the code in it)
      expect(code.slice(code.indexOf('prettier-ignore'))).not.toContain('</script')
      const values = [1, null, text, [text], {[text]: text}, {a: {[text]: text}}, {[text]: `${text}1`}]
      for (const validator of Object.values<Validator>(loadValidators(code))) {
        values.forEach(_ => validator.is(_) || validator.errors(_))
        expect(() => validator['~standard'].validate(text)).not.toThrow()
      }
      expect(globalThis).not.toHaveProperty('pwned')
    }
  })

  test('gets no code in through tsType', async () => {
    const withType = (tsType: string) => generate({type: 'object', properties: {a: {tsType}}})
    for (const text of EVIL.filter(_ => _ !== '__proto__')) {
      await expect(withType(`string${text}`)).rejects.toThrow('is not a single type')
      await expect(withType(`string }\n${text}`)).rejects.toThrow('is not a single type')
    }
    expect(await withType('Map<string, number>')).toContain('a?: Map<string, number>;')
  })

  test('can not make checking a value slow', async () => {
    // A slow pattern only gets texts that aren't too long
    const slow = await rootOf({type: 'string', maxLength: 10, pattern: '^(a+)+$'})
    const long = 'a'.repeat(100_000) + '!'
    expect(slow.errors(long)).toEqual([{message: 'must have at most 10 characters', path: []}])
    const parts = [
      {$ref: '#/definitions/Slow'},
      {allOf: [{$ref: '#/definitions/Slow'}]},
      {anyOf: [{pattern: '^(a+)+$'}, {type: 'number'}]},
    ]
    for (const part of parts) {
      const definitions = {Slow: {pattern: '^(a+)+$'}}
      const $schema = 'https://json-schema.org/draft/2020-12/schema'
      expect((await rootOf({$schema, ...part, maxLength: 10, definitions})).is(long)).toBe(false)
    }
    // Unions in unions, where each value could be meant for any
    const tree = await rootOf({
      anyOf: ['a', 'b', 'c'].map(_ => ({
        type: 'object',
        properties: {next: {$ref: '#'}, [_]: {type: 'string'}},
        required: ['next', _],
      })),
    })
    let value: object = {}
    for (let i = 0; i < 12; i++) {
      value = {next: value}
    }
    expect(tree.errors(value)).not.toEqual([])
    // The same value in several parts of a schema, on each level
    const twice = {
      type: 'object',
      properties: {next: {$ref: '#/definitions/Node'}},
      allOf: [{properties: {next: {$ref: '#/definitions/Node'}}}],
    }
    const deep = (end: unknown, levels = 60) => {
      let value = end
      for (let i = 0; i < levels; i++) {
        value = {next: value}
      }
      return value
    }
    for (const keyword of ['anyOf', 'oneOf', 'allOf']) {
      const other = {...twice, allOf: undefined, required: [keyword === 'oneOf' ? 'x' : 'next']}
      const node = await rootOf({
        $ref: '#/definitions/Node',
        definitions: {Node: keyword === 'allOf' ? twice : {[keyword]: [other, twice, {type: 'null'}]}},
      })
      expect(node.is(deep({}))).toBe(true)
      expect(node.is(deep(1))).toBe(false)
      expect(node.is(deep({}))).toBe(true)
      expect(node.errors(deep(1))).not.toEqual([])
    }
    // Generating the code
    const chain = Array.from({length: 40}, (_, i) => [
      `d${i}`,
      {allOf: [1, 2].map(() => ({$ref: `#/definitions/d${i + 1}`}))},
    ])
    const definitions = {...Object.fromEntries(chain), d40: {type: 'object', properties: {a: {}}}}
    const $schema = 'https://json-schema.org/draft/2019-09/schema'
    expect(await generate({$schema, allOf: [definitions.d0], unevaluatedProperties: false, definitions})).toContain(
      'is(',
    )
    // A long list
    const unique = await rootOf({uniqueItems: true})
    expect(unique.is(Array.from({length: 50_000}, (_, id) => ({id})))).toBe(true)
  }, 5000)
})

test('isOneType', () => {
  const types = [
    'Date // as returned by the API',
    'Date extends object ? 1 : 2',
    "import('./x').Foo<A>['b'][]",
    "| 'a'\n  | 'b;'\n  | -1",
    'Map<\n  string,\n  number\n>',
    '<T>(x: T) => T',
    'abstract new () => X',
    '`first line\n  ${string}\nthird`',
    '`${`a${string}`}`',
    '{\n  a: 1\n  b(): void\n}',
    'A extends B\n  ? C\n  : D',
    '(value: any) => value is string',
    'readonly string[]',
    '{toString(): string; valueOf: () => number}',
    '{-readonly [K in keyof T]-?: T[K]}',
    '{\n  [key: string]: unknown\n  readonly a?: 1,\n  new: 2}',
    '[first: string, second?: number, ...rest: A[]]',
    '[string, number?, ...A[]]',
    '<T,>(this: X, ...a: T[]) => asserts a is T',
    'A /* x */ | B',
  ]
  const others = [
    ...['', ' ', '// x', 'string)', '(string', 'string /* x', '"\\', '`${evil'],
    ...['string; evil()', 'string\nevil()', 'string evil()', 'evil()', 'string |\n evil()', '{} evil()'],
    ...['string /*\n*/ evil()', 'string // \u2028evil()', "`${'`'}`;evil()//'", '"a\n";evil()', 'A = evil()'],
    ...[
      'A\n<T>evil()',
      'A\n[evil()]',
      'A\n(evil())',
      'A\n`${evil()}`',
      'A\n+evil()',
      'A\n/evil/',
      'Array<string>(evil())',
      '(string; evil())',
      '(string /*)',
      '{a: string /*}',
      '{a = evil()}',
      '(a = evil()) => 1',
      'A ? evil() : 1',
      'if',
      'A >\nevil()',
    ],
  ]
  expect(types.filter(_ => !isOneType(_))).toEqual([])
  expect(others.filter(isOneType)).toEqual([])
})
