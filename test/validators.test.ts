import {describe, expect, test} from 'bun:test'
import {mkdtempSync, rmSync, writeFileSync} from 'fs'
import {tmpdir} from 'os'
import {join} from 'path'
import {format} from 'prettier'
import ts from 'typescript'
import {compile, compileFiles, compileFromFile, compileToOneFile, JSONSchema, Options} from '../src'
import {isOneType} from '../src/typeText'
import {hasOnly} from './e2eCases'
import {loadModules, loadValidators} from './loadValidators'
import {STANDARD} from './standardSchema'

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

/** The type errors in files of a strict project, given by their names without `.ts` */
function typeErrorsIn(codes: Record<string, string>): string[] {
  // (TypeScript has forward slashes on Windows too)
  const files = new Map(
    Object.entries(codes).map(([name, code]) => [join(process.cwd(), `${name}.ts`).replace(/\\/g, '/'), code]),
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
  host.directoryExists = undefined // (these files are in none)
  const program = ts.createProgram([...files.keys()], options, host)
  return ts.getPreEmitDiagnostics(program).map(_ => ts.flattenDiagnosticMessageText(_.messageText, '\n'))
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

  test('are not there without the option', async () =>
    expect(await compile(PERSON as JSONSchema, 'Root')).not.toContain('const'))
})

/** Compiles schemas in files of their own, into one output or into files that import each other */
async function compileSet(
  schemas: Record<string, object>,
  options: Partial<Options> = {},
  /** Files that are not compiled, but can be referred to */
  others: Record<string, object> = {},
  prefix = 'validators-',
) {
  const directory = mkdtempSync(join(tmpdir(), prefix))
  try {
    const names = Object.keys(schemas)
    const files = names.map(_ => join(directory, `${_}.json`))
    names.forEach((name, i) => writeFileSync(files[i], JSON.stringify(schemas[name])))
    Object.keys(others).forEach(_ => writeFileSync(join(directory, `${_}.json`), JSON.stringify(others[_])))
    const all = {bannerComment: '', ...options, validators: true}
    const oneFile = await compileToOneFile(files, all)
    const outputs = files.map((filename, i) => ({filename, outputPath: `${names[i]}.ts`}))
    const codes = await compileFiles(outputs, all)
    return {oneFile, imports: Object.fromEntries(names.map((name, i) => [name, codes[i]]))}
  } finally {
    rmSync(directory, {recursive: true})
  }
}

/** The validators in each file of the output */
const loadSet = (imports: Record<string, string>): Record<string, Record<string, Validator>> => {
  const modules = loadModules(Object.fromEntries(Object.entries(imports).map(([name, code]) => [`./${name}.js`, code])))
  return Object.fromEntries(Object.keys(imports).map(_ => [_, modules[`./${_}.js`]]))
}

suite('the validators of many schemas', () => {
  const object = (title: string, properties: object, others: object = {}) => ({
    title,
    type: 'object',
    properties,
    ...others,
  })
  const CIRCLE = {
    person: object(
      'Person',
      {name: {type: 'string', minLength: 1}, home: {$ref: 'address.json'}},
      {required: ['name']},
    ),
    address: object('Address', {city: {$ref: 'city.json'}, owner: {$ref: 'person.json'}}),
    city: object('City', {zip: {type: 'string', pattern: '^\\d+$'}, mayor: {$ref: 'person.json'}}, {required: ['zip']}),
  }
  const RIGHT = {name: 'Ada', home: {city: {zip: '1', mayor: {name: 'Bo'}}, owner: {name: 'Cy'}}}
  const WRONG = {name: 'Ada', home: {city: {zip: 'x', mayor: {}}, owner: {name: ''}}}
  const ISSUES = [
    {message: 'must match the pattern ^\\d+$', path: ['home', 'city', 'zip']},
    {message: 'is required', path: ['home', 'city', 'mayor', 'name']},
    {message: 'must have at least 1 character', path: ['home', 'owner', 'name']},
  ]

  test('go into one output', async () => {
    const {oneFile} = await compileSet(CIRCLE)
    const {Address, City, Person, ...others} = loadValidators(oneFile)
    expect(others).toEqual({})
    expect(Person.is(RIGHT)).toBe(true)
    expect(Person.errors(WRONG)).toEqual(ISSUES)
    expect(Address.is(WRONG.home)).toBe(false)
    expect(City.is({zip: '12'})).toBe(true)
  })

  test('go into files that import each other in a circle, whichever comes first', async () => {
    const {imports} = await compileSet(CIRCLE)
    expect(imports.person).toContain('import {Address} from "./address.js"')
    expect(imports.person).not.toContain('\\d+')
    for (const names of [Object.keys(CIRCLE), Object.keys(CIRCLE).reverse()]) {
      const {address, city, person} = loadSet(Object.fromEntries(names.map(_ => [_, imports[_]])))
      expect(person.Person.is(RIGHT)).toBe(true)
      expect(person.Person.errors(WRONG)).toEqual(ISSUES)
      expect(address.Address.is(WRONG.home)).toBe(false)
      expect(city.City.is({zip: '12'})).toBe(true)
    }
  })

  test('have no type errors, whatever the types are called', async () => {
    const names = ['Error', 'Set', 'Validator', 'ValidationError', 'Object', 'check', 'checkError', 'e']
    const SETS: Record<string, Record<string, object>> = {
      circle: CIRCLE,
      // (every one refers to all others)
      names: Object.fromEntries(
        names.map((name, i) => [
          `file${i}`,
          object(name, Object.fromEntries(names.map((_, j) => [_, {$ref: `file${j}.json`}])), {minProperties: i % 2}),
        ]),
      ),
      sameName: {
        a: object('A', {x: {$ref: '#/definitions/Thing'}}, {definitions: {Thing: object('Thing', {n: {minimum: 1}})}}),
        b: object(
          'B',
          {x: {$ref: '#/definitions/Thing'}, a: {$ref: 'a.json#/definitions/Thing'}},
          {
            definitions: {Thing: object('Thing', {n: {minimum: 2}})},
          },
        ),
      },
      enums: {
        color: {title: 'Color', type: 'string', enum: ['r', 'g'], tsEnumNames: ['Red', 'Green']},
        car: object('Car', {color: {$ref: 'color.json'}, colors: {type: 'array', items: {$ref: 'color.json'}}}),
      },
    }
    const files: Record<string, string> = {}
    for (const [name, schemas] of Object.entries(SETS)) {
      for (const exportSchema of [false, true]) {
        const {imports, oneFile} = await compileSet(schemas, {exportSchema})
        const folder = `${name}${exportSchema}`
        files[`${folder}/one`] = oneFile
        Object.entries(imports).forEach(([file, code]) => (files[`${folder}/${file}`] = code))
        loadValidators(oneFile)
        const loaded = loadSet(imports)
        if (name === 'names') {
          names.forEach((_, i) => {
            const [validator] = Object.values(loaded[`file${i}`])
            expect(validator.is({Set: {e: {Error: {}}}})).toBe(true)
            expect(validator.is({Set: {}})).toBe(false)
          })
        }
      }
    }
    expect(typeErrorsIn(files)).toEqual([])
  })

  test('are as Prettier wants them', async () => {
    for (const semi of [true, false]) {
      const style = {semi, singleQuote: true, tabWidth: 4}
      const {imports, oneFile} = await compileSet(CIRCLE, {style})
      const options = {bracketSpacing: false, printWidth: 120, trailingComma: 'none', ...style} as const
      for (const code of [oneFile, ...Object.values(imports)]) {
        expect(await format(code, {parser: 'typescript', ...options})).toBe(code)
      }
    }
  })

  test('tell types with one name and text apart if they allow different values', async () => {
    const kind = (pattern: string) => ({definitions: {Kind: {type: 'string', pattern}}})
    const schemas = {
      person: object('Person', {kind: {$ref: '#/definitions/Kind'}}, kind('^p')),
      company: object('Company', {kind: {$ref: '#/definitions/Kind'}}, kind('^c')),
    }
    const {imports, oneFile} = await compileSet(schemas)
    const {Company, CompanyKind, Person, PersonKind} = loadValidators(oneFile)
    expect([PersonKind.is('p'), PersonKind.is('c'), CompanyKind.is('c')]).toEqual([true, false, true])
    expect([Person.is({kind: 'c'}), Company.is({kind: 'c'})]).toEqual([false, true])
    const loaded = loadSet(imports)
    expect([loaded.person.Kind.is('c'), loaded.company.Kind.is('c')]).toEqual([false, true])

    const same = await compileSet({...schemas, company: {...schemas.company, ...kind('^p')}})
    expect(Object.keys(loadValidators(same.oneFile)).sort()).toEqual(['Company', 'Kind', 'Person'])
  })

  test('hand their schemas over with exportSchema', async () => {
    const {imports, oneFile} = await compileSet(CIRCLE, {exportSchema: true})
    for (const validators of [loadValidators(oneFile), ...Object.values(loadSet(imports))]) {
      const [name, validator]: [string, any] = Object.entries(validators)[0]
      expect(validator['~standard'].jsonSchema.input({target: 'draft-07'})).toMatchObject({title: name})
    }
  })

  test('mean by a dynamic reference what its own file does', async () => {
    const $schema = 'https://json-schema.org/draft/2020-12/schema'
    const {imports, oneFile} = await compileSet({
      root: {
        ...object('Root', {list: {$ref: 'list.json'}}),
        $schema,
        $defs: {item: {$dynamicAnchor: 'item', type: 'string'}},
      },
      list: {
        ...object('List', {items: {type: 'array', items: {$dynamicRef: '#item'}}}),
        $schema,
        $defs: {item: {$dynamicAnchor: 'item', type: ['string', 'number']}},
      },
    })
    const loaded = loadSet(imports)
    for (const {List, Root} of [loadValidators(oneFile), {List: loaded.list.List, Root: loaded.root.Root}]) {
      expect([List.is({items: [1]}), Root.is({list: {items: [1]}})]).toEqual([true, false])
      expect([List.is({items: ['a']}), Root.is({list: {items: ['a']}})]).toEqual([true, true])
    }
  })

  test('find each other by $id', async () => {
    const {imports, oneFile} = await compileSet({
      a: {...object('A', {b: {$ref: 'https://example.com/b'}}), $id: 'https://example.com/a'},
      b: {...object('B', {n: {type: 'integer'}}), $id: 'https://example.com/b'},
    })
    for (const {A} of [loadValidators(oneFile), loadSet(imports).a]) {
      expect([A.is({b: {n: 1}}), A.is({b: {n: 1.5}})]).toEqual([true, false])
    }
  })

  test('check formats as the draft of each file says', async () => {
    const day = {type: 'string', format: 'date'}
    const {imports, oneFile} = await compileSet({
      old: {...object('Old', {day}), $schema: 'http://json-schema.org/draft-07/schema#'},
      young: {...object('Young', {day}), $schema: 'https://json-schema.org/draft/2020-12/schema'},
    })
    const loaded = loadSet(imports)
    for (const {Old, Young} of [loadValidators(oneFile), {Old: loaded.old.Old, Young: loaded.young.Young}]) {
      expect([Old.is({day: 'x'}), Young.is({day: 'x'})]).toEqual([false, true])
    }
  })

  test('work beside an OpenAPI document', async () => {
    const {imports} = await compileSet({
      api: {
        openapi: '3.1.0',
        info: {title: 'Api', version: '1'},
        paths: {},
        components: {schemas: {Pet: object('Pet', {age: {type: 'integer'}, home: {$ref: 'city.json'}})}},
      },
      ...CIRCLE,
    })
    const {api, person} = loadSet(imports)
    expect([api.Pet.is({age: 1, home: {zip: '1'}}), api.Pet.is({age: 1, home: {}})]).toEqual([true, false])
    expect(person.Person.errors(WRONG)).toEqual(ISSUES)
    expect(typeErrorsIn(imports)).toEqual([])
  })

  test('check files with a percent code in their path', async () => {
    const {imports, oneFile} = await compileSet(CIRCLE, {}, {}, 'my%20validators-')
    for (const {Person} of [loadValidators(oneFile), loadSet(imports).person]) {
      expect([Person.is(RIGHT), Person.is(5), Person.is({})]).toEqual([true, false, false])
    }
  })

  test('import what an extends has', async () => {
    const properties = {id: {type: 'string', minLength: 2}, x: {type: 'string'}, y: {type: 'string'}}
    const {imports} = await compileSet({
      child: {...object('Child', {z: {type: 'string'}}), extends: object('Base', properties, {required: ['id']})},
      other: object('Other', {b: {$ref: 'child.json#/extends'}}),
    })
    const {child, other} = loadSet(imports)
    expect(child.Base.is({id: 'ab'})).toBe(true)
    expect(other.Other.errors({b: {id: 'x'}})).toEqual([
      {message: 'must have at least 2 characters', path: ['b', 'id']},
    ])
    expect(typeErrorsIn(imports)).toEqual([])
  })

  test('have names of their own beside what the banner or an OpenAPI document imports', async () => {
    const custom = 'export interface Validator {a?: string}\nexport interface Issue {a?: string}'
    const {imports, oneFile} = await compileSet(CIRCLE, {
      bannerComment: 'import type {Issue, Validator} from "./custom.js"\nexport type Mine = Issue | Validator',
    })
    expect(typeErrorsIn({custom, oneFile, ...imports})).toEqual([])

    const api = {openapi: '3.1.0', info: {title: 'Api', version: '1'}, paths: {}}
    const withError = await compileSet({
      api: {...api, components: {schemas: {Pet: object('Pet', {e: {$ref: 'error.json'}, s: {$ref: 'set.json'}})}}},
      error: object('Error', {message: {type: 'string'}}),
      set: object('Set', {message: {type: 'string'}}),
    })
    expect(typeErrorsIn(withError.imports)).toEqual([])

    const issues = await compileSet({
      a: object('Issue', {x: {not: {$ref: 'b.json'}}}),
      b: object('Issue', {y: {type: 'string'}}, {required: ['y']}),
    })
    expect(typeErrorsIn(issues.imports)).toEqual([])
    const {Issue} = loadSet(issues.imports).a
    expect([Issue.is({x: {y: 'a'}}), Issue.is({x: {}})]).toEqual([false, true])
  })

  test('are left out for a type that is only used with more beside the $ref, also if it gets another name', async () => {
    const kind = (key: string) => ({definitions: {Kind: {type: 'object', properties: {[key]: {type: 'string'}}}}})
    const use = (file: string) => ({k: {$ref: `${file}.json#/definitions/Kind`, minProperties: 3}})
    const {oneFile} = await compileSet(
      {person: object('Person', use('p')), company: object('Company', use('c'))},
      {},
      {p: kind('p'), c: kind('c')},
    )
    expect(oneFile).toContain('interface PersonKind')
    expect(Object.keys(loadValidators(oneFile)).sort()).toEqual(['Company', 'Person'])
    expect(loadValidators(oneFile).Person.is({k: {}})).toBe(false)
  })

  test('check a file that is not compiled as those do that refer to it', async () => {
    const person = {
      ...object('Person', {m: {$ref: 'common.json#/$defs/Mail'}}),
      $schema: 'https://json-schema.org/draft/2020-12/schema',
    }
    const common = {$defs: {Mail: {type: 'string', format: 'email'}}}
    const other = object('Other', {})
    const old = {...object('Old', {}), $schema: 'http://json-schema.org/draft-07/schema#'}
    const {imports, oneFile} = await compileSet({person, other, old}, {}, {common})
    for (const {Person} of [loadValidators(oneFile), loadSet(imports).person]) {
      expect(Person.is({m: 'nope'})).toBe(true)
    }
  })

  test('tell definitions apart that their drafts read differently', async () => {
    const definitions = {Kind: {type: 'object', properties: {n: {type: 'integer', divisibleBy: 5}}}}
    const schema = (title: string, draft: string) => ({
      ...object(title, {k: {$ref: '#/definitions/Kind'}}, {definitions}),
      $schema: `http://json-schema.org/${draft}/schema#`,
    })
    const {oneFile} = await compileSet({a: schema('A', 'draft-03'), b: schema('B', 'draft-07')})
    const {A, AKind, B, BKind} = loadValidators(oneFile)
    expect([A, AKind, B, BKind].map((_, i) => _.is(i % 2 ? {n: 3} : {k: {n: 3}}))).toEqual([false, false, true, true])
  })

  test('find other files by $id from an OpenAPI document, and leave its formats alone', async () => {
    const Pet = object('Pet', {home: {$ref: 'https://example.com/address'}, born: {type: 'string', format: 'date'}})
    const {imports, oneFile} = await compileSet({
      api: {openapi: '3.1.0', info: {title: 'Api', version: '1'}, paths: {}, components: {schemas: {Pet}}},
      address: {...object('Address', {city: {type: 'string'}}), $id: 'https://example.com/address'},
      owner: object('Owner', {pet: {$ref: 'api.json#/components/schemas/Pet'}}),
    })
    const {api, owner} = loadSet(imports)
    expect([api.Pet.is({born: 'x'}), api.Pet.is({home: {city: 1}})]).toEqual([true, false])
    for (const {Owner} of [owner, loadValidators(oneFile)]) {
      expect(Owner.is({pet: {born: 'x'}})).toBe(true)
    }
  })

  test('each have their own rules if one file is the type of another', async () => {
    const {imports, oneFile} = await compileSet({
      email: {title: 'Email', type: 'string', minLength: 1},
      short: {$ref: 'email.json', maxLength: 9},
    })
    const all = Object.values(loadValidators(oneFile))
    const answers = (validators: any[]) => validators.map(_ => ['', 'a', '0123456789'].map(_.is)).sort()
    expect(answers(all)).toEqual([
      [false, true, false],
      [false, true, true],
    ])
    expect(answers(Object.values(loadSet(imports)).flatMap(_ => Object.values(_)))).toEqual(answers(all))
    expect(typeErrorsIn({oneFile, ...imports})).toEqual([])
  })

  test('are left out for a definition with a mistake that nothing uses', async () => {
    const Unused = {type: 'string', pattern: '(?i)^a'}
    const definitions = {Unused, Too: object('Too', {u: {$ref: '#/definitions/Unused'}}), Fine: {type: 'string'}}
    const {imports} = await compileSet({a: object('A', {}, {definitions}), b: object('B', {})})
    expect(Object.keys(loadSet(imports).a).sort()).toEqual(['A', 'Fine'])
    expect(imports.a).toContain('// No validator for Unused: there is a mistake in its schema')
    const used = object('A', {u: {$ref: '#/definitions/Unused'}}, {definitions})
    await expect(compileSet({a: used, b: object('B', {})})).rejects.toThrow('not a regular expression')
  })

  test('are the same whatever else is compiled', async () => {
    const drafts = {4: 'http://json-schema.org/draft-04/schema#', 7: 'http://json-schema.org/draft-07/schema#'}
    const newest = 'https://json-schema.org/draft/2020-12/schema'
    const api = {openapi: '3.1.0', info: {title: 'Api', version: '1'}, paths: {}}
    const common = {
      definitions: {Mail: {type: 'string', format: 'email'}, props: {m: {type: 'string', format: 'email'}}},
    }
    const mail = {$ref: 'common.json#/definitions/Mail'}
    const person = {...object('Person', {m: mail}), $schema: drafts[7]}
    const withApi = {person, api: {...api, components: {schemas: {Pet: object('Pet', {m: mail})}}}}
    const {Person} = loadSet((await compileSet(withApi, {}, {common})).imports).person
    expect(Person.is({m: 'nope'})).toBe(false)

    const properties = {$ref: 'common.json#/definitions/props'}
    const map = await compileSet({a: {...object('A', properties), $schema: newest}, b: object('B', {})}, {}, {common})
    expect([loadValidators(map.oneFile), loadSet(map.imports).a].map(_ => _.A.is({m: 'x'}))).toEqual([true, true])

    const fifth = {type: 'integer', divisibleBy: 5}
    const older = await compileSet(
      {
        a: {...object('A', {m: {$ref: 'x.json'}}), $schema: drafts[7]},
        b: {...object('B', {m: {$ref: 'x.json'}}), $schema: drafts[4]},
      },
      {},
      {x: fifth},
    )
    expect([loadValidators(older.oneFile), loadSet(older.imports).a].map(_ => _.A.is({m: 3}))).toEqual([true, true])

    const $id = 'https://example.com/x'
    const same = await compileSet({
      z: {...object('Z', {v: {type: 'string'}}), $id},
      a: {...object('A', {v: {type: 'number'}}), $id},
      c: object('C', {x: {$ref: $id}}),
    })
    expect(same.imports.c).toContain('x?: A')
    const {C} = loadSet(same.imports).c
    expect([C.is({x: {v: 1}}), C.is({x: {v: 's'}})]).toEqual([true, false])

    const k = object('K', {k: {type: 'string'}})
    const copied = await compileSet({a: k, z: object('Z', {k: {$ref: 'copy.json'}})}, {}, {copy: k})
    expect(Object.keys(loadSet(copied.imports).z)).toEqual(['Z', 'K'])
  })

  test('have no name in common with the type for Ajv', async () => {
    const {imports} = await compileSet(
      {a: object('A', {x: {not: {$ref: 'b.json'}}}), b: object('JSONSchemaType', {y: {type: 'string'}})},
      {exportSchema: 'ajv'},
    )
    expect(imports.a).toContain('import {JSONSchemaType as JSONSchemaType1} from "./b.js"')
  })

  test('take from an OpenAPI document what its own do', async () => {
    const member = (kind: string) => object(kind, {kind: {type: 'string'}, [kind]: {type: 'boolean'}})
    const schemas = {
      Cat: member('Cat'),
      Dog: member('Dog'),
      Pet: {
        oneOf: ['Cat', 'Dog'].map(_ => ({$ref: `#/components/schemas/${_}`})),
        discriminator: {propertyName: 'kind'},
      },
      Home: object('Home', {cat: {$ref: '#/components/schemas/Cat', required: ['id']}}),
    }
    const {imports} = await compileSet({
      api: {openapi: '3.0.3', info: {title: 'Api', version: '1'}, paths: {}, components: {schemas}},
      owner: object('Owner', {
        home: {$ref: 'api.json#/components/schemas/Home'},
        pet: {$ref: 'api.json#/components/schemas/Pet'},
      }),
    })
    const {api, owner} = loadSet(imports)
    const [pet, home] = [{kind: 'Cat', Cat: true}, {cat: {kind: 'Cat'}}]
    expect([api.Pet.is(pet), api.Home.is(home), owner.Owner.is({pet}), owner.Owner.is({home})]).toEqual(
      Array(4).fill(true),
    )
    expect(owner.Owner.is({pet: {kind: 'zzz'}})).toBe(false)
  })

  test('take little time for large schemas that several files have a copy of, or with a mistake', async () => {
    const names = Array.from({length: 300}, (_, i) => `D${i}`)
    const properties = (i: number) =>
      Object.fromEntries([1, 2, 3].map(_ => [`p${_}`, {$ref: `#/definitions/D${(3 * i + _) % names.length}`}]))
    const definitions = Object.fromEntries(names.map((name, i) => [name, object(name, properties(i))]))
    const schema = (title: string, others = {}) =>
      object(title, {d: {$ref: '#/definitions/D0'}}, {definitions: {...definitions, ...others}})
    const start = Date.now()
    await compileSet({a: schema('A'), b: schema('B', {Unused: {type: 'string', pattern: '(?i)^a'}}), c: schema('C')})
    expect(Date.now() - start).toBeLessThan(15_000)
  }, 60_000)

  test('name the file of a schema that would check the same value forever', () =>
    expect(compileSet({...CIRCLE, loop: {title: 'Loop', allOf: [{$ref: '#'}]}})).rejects.toThrow('loop.json'))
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
    keyNames: {
      type: 'object',
      properties: {a: {type: 'string'}},
      required: ['a'],
      additionalProperties: false,
      propertyNames: {
        anyOf: [{enum: [200, 404]}, {minimum: 3}, {properties: {a: {}}, required: ['a']}, {pattern: '^a'}],
      },
    },
    Infinity: {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      title: 'Infinity',
      type: 'array',
      anyOf: [{prefixItems: [{type: 'string'}]}, {items: {type: 'number'}}],
      unevaluatedItems: false,
    },
  }

  test('has no type errors in a strict project', async () => {
    const files: Record<string, string> = {}
    for (const [name, schema] of Object.entries(SCHEMAS)) {
      files[name] = await generate(schema)
      files[`${name}_exported`] = await generate(schema, {exportSchema: true})
    }
    files.use = `import {Person} from './PERSON.js'
export const name: string = Person.parse(null).name
export function use(value: unknown): string | undefined {
  return Person.is(value) ? value.address?.city : undefined
}`
    expect(typeErrorsIn(files)).toEqual([])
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

  test('schemas in a list of types', async () => {
    const type = ['string', {type: 'object', properties: {a: {type: 'number', required: true}}}]
    for (const $schema of ['http://json-schema.org/draft-03/schema#', undefined]) {
      expect(await valid({$schema, type}, ['a', 1, {a: 1}, {}])).toEqual(['a', {a: 1}])
      const inRequired = {$schema, type: 'object', properties: {p: {type}}, required: ['p']}
      expect(await valid(inRequired, [{p: 'a'}, {p: 1}, {}])).toEqual([{p: 'a'}])
    }
  })

  test('a dynamic reference that leads nowhere is only an error if it is used', async () => {
    const lost = {$dynamicRef: '#missing'}
    expect(await valid({$defs: {lost}, type: 'string'}, ['a', 1])).toEqual(['a'])
    await expect(rootOf({properties: {lost}})).rejects.toThrow('#missing')
  })

  test('divisibleBy and disallow', async () => {
    expect(await valid({divisibleBy: 2}, [2, 3, 'a'])).toEqual([2, 'a'])
    expect(await valid({disallow: 'string'}, ['a', 1])).toEqual([1])
    expect(await valid({disallow: ['string', {minimum: 2}]}, ['a', 1, 3])).toEqual([1])
    // They mean nothing in later drafts
    const $schema = 'http://json-schema.org/draft-07/schema#'
    expect(await valid({$schema, divisibleBy: 2, disallow: ['number', 'admin']}, [3])).toEqual([3])
    expect(await valid({disallow: true}, [3])).toEqual([3])
    // Other names for the drafts that have them, and a mistake in one that does
    for (const older of ['http://json-schema.org/draft-02/schema#', 'http://json-schema.org/schema#']) {
      expect(await valid({$schema: older, divisibleBy: 2}, [2, 3])).toEqual([2])
    }
    const draft3 = 'http://json-schema.org/draft-03/schema#'
    await expect(rootOf({$schema: draft3, disallow: ['string', 'int']})).rejects.toThrow('"int"')
    await expect(rootOf({$schema: draft3, disallow: true})).rejects.toThrow('"disallow" must be')
  })

  test('required: true in a property makes it required', async () => {
    const schema = {
      type: 'object',
      properties: {a: {type: 'string', required: true}, b: {$ref: '#/definitions/B'}, c: {}},
      definitions: {B: {type: 'number', required: true}},
    }
    expect(await valid(schema, [{}, {a: ''}, {a: '', b: 1}])).toEqual([{a: '', b: 1}])
    // On the way of a $ref, and in a schema that has required properties itself
    const X = {type: 'object', required: true, properties: {x: {type: 'string', required: true}}}
    const chain = {
      type: 'object',
      properties: {first: {$ref: '#/definitions/X'}, second: {$ref: '#/definitions/Y'}},
      definitions: {
        X,
        Y: {type: 'object', properties: {x: {$ref: '#/definitions/X'}, z: {$ref: '#/definitions/Z'}}},
        Z: {$ref: '#/definitions/S', required: true},
        S: {type: 'string'},
      },
    }
    const [first, z] = [{x: ''}, '']
    expect(await valid(chain, [{first}, {first, second: {x: first}}, {first, second: {x: first, z}}, {}])).toEqual([
      {first},
      {first, second: {x: first, z}},
    ])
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
    for (const keyword of ['dependencies', 'dependentRequired']) {
      const values = [{x: 1}, {x: 1, a: 1, b: 1}]
      expect(await valid({type: 'object', [keyword]: {x: refTo('names')}, lists}, values)).toEqual([values[1]])
    }
  })

  test('an empty list or nothing can stand for an empty map', async () => {
    for (const empty of [null, []]) {
      const schema = {type: 'object', properties: empty, patternProperties: empty, dependencies: empty, required: null}
      expect(await valid(schema, [{a: 1}, 1])).toEqual([{a: 1}])
    }
  })
})

suite('patterns', () => {
  test('mean what they do with the u flag, also with escapes that need it off', async () => {
    const values = ['é-', 'p{L}-', 'a']
    expect(await valid({pattern: '^\\p{L}\\-$'}, values)).toEqual(['é-'])
    expect(await valid({pattern: '^[\\p{L}\\-\\"]+$'}, values)).toEqual(['é-', 'a'])
    expect(await valid({pattern: '^\\w\\-$'}, ['a-', 'a'])).toEqual(['a-'])
    expect(await valid({pattern: '^[\\p{L}\\_\\-]+$'}, ['é_-', '1'])).toEqual(['é_-'])
    // Some mean something else without their backslash, or with the flag
    expect(await valid({pattern: '^a{1\\,2}$'}, ['a{1,2}', 'a'])).toEqual(['a{1,2}'])
    const pairs = '^(?:[\\w\\ ]|[\\uD800-\\uDBFF][\\uDC00-\\uDFFF])+$'
    expect(await valid({pattern: pairs}, ['hi 😀', '!'])).toEqual(['hi 😀'])
    const range = '^[\\uD83D\\uDE00-\\uD83D\\uDE4F\\_]+$'
    expect(await valid({pattern: range}, ['😀_', 'a'])).toEqual(['😀_'])
    const dash = '^[\\uD83D\\uDE00\\-\\uD83D\\uDE02\\_]$'
    expect(await valid({pattern: dash}, ['😀', '😁', '-'])).toEqual(['😀', '-'])
    expect(await valid({pattern: '^[\\w\\ \\uD83D\\uDE00]$'}, ['😀', '!'])).toEqual(['😀'])
    expect(await valid({pattern: '^[\\p{L}\\{\\,\\}]+$'}, ['é{,}', '1'])).toEqual(['é{,}'])
    expect(await valid({pattern: '^[{\\,]\\{\\,.\\}$'}, ['{{,😀}', ',{,ab}'])).toEqual(['{{,😀}'])
    // An emoji is one character
    expect(await valid({pattern: '^.\\@[😀😁]$'}, ['😀@😁', 'a@b'])).toEqual(['😀@😁'])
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

test('go together with exportSchema, whose constants have names of their own', async () => {
  const schema = {
    title: 'Person',
    type: 'object',
    properties: {a: {title: 'PersonSchema', type: 'object', properties: {b: {type: 'string', minLength: 2}}}},
  } as const
  for (const exportSchema of [true, 'ajv'] as const) {
    const code = await compile(schema, 'A', {validators: true, exportSchema})
    expect(code).toMatch(/^export const PersonSchema1: /m)
    const {Person, PersonSchema} = loadValidators(code)
    expect([Person.is({a: {b: 'c'}}), PersonSchema.is({b: 'cd'})]).toEqual([false, true])
  }
})

suite('with exportSchema, the validator of the schema hands it over', () => {
  const TOOL = `${STANDARD}
export declare function tool<Input>(schema: Standard<unknown, Input>, execute: (input: Input) => void): void
export declare function infer<T extends Standard<any, any>>(schema: T): NonNullable<T['~standard']['types']>['input']
`
  const DRAFTS = {
    'draft-07': 'http://json-schema.org/draft-07/schema#',
    'draft-2020-12': 'https://json-schema.org/draft/2020-12/schema',
  }
  const convert = async (schema: object, target: string, options: Partial<Options> = {}): Promise<any> => {
    const root: any = await rootOf(schema, {exportSchema: true, ...options})
    return root['~standard'].jsonSchema.input({target})
  }

  test('for either draft, as a copy', async () => {
    const {Person, Address}: any = await validatorsOf(PERSON, {exportSchema: true})
    const {input, output} = Person['~standard'].jsonSchema
    for (const [target, $schema] of Object.entries(DRAFTS)) {
      expect(input({target})).toEqual({$schema, ...PERSON})
      expect(output({target})).toEqual({$schema, ...PERSON})
    }
    // (as the AI SDK does)
    input({target: 'draft-07'}).definitions.Address.additionalProperties = false
    expect(input({target: 'draft-07'}).definitions).toEqual(PERSON.definitions)
    expect(Person['~standard'].validate({name: 'Ada'})).toEqual({value: {name: 'Ada'}})
    expect(Person.parse({name: 'Ada'})).toEqual({name: 'Ada'})
    expect(Address['~standard'].jsonSchema).toBeUndefined()
  })

  test('and says which draft it is for, whichever it was written for', async () => {
    const schema = {$schema: DRAFTS['draft-07'], type: 'object', properties: {a: {type: 'string'}}}
    const $schema = DRAFTS['draft-2020-12']
    expect(await convert(schema, 'draft-2020-12')).toEqual({...schema, $schema})
  })

  test('not without exportSchema, nor if the schema is true or false', async () => {
    expect(await generate(PERSON)).not.toMatch(/jsonSchema|onvertible/)
    expect(await compile(PERSON as JSONSchema, 'Root', {exportSchema: true})).not.toMatch(/jsonSchema|onvertible/)
    expect(await compile(true, 'Root', {exportSchema: true, validators: true})).not.toMatch(/jsonSchema|onvertible/)
  })

  test('or an error, for a draft that would read it in another way', async () => {
    const old = 'draft-07'
    const now = 'draft-2020-12'
    const object = (a: object) => ({type: 'object', properties: {a}})
    const cases: [object, string, string[]][] = [
      [object({type: 'array', prefixItems: [{type: 'string'}]}), 'prefixItems', [old]],
      [{type: 'object', dependentRequired: {a: ['b']}}, 'dependentRequired', [old]],
      [{type: 'object', unevaluatedProperties: false}, 'unevaluatedProperties', [old]],
      [object({type: 'array', items: [{type: 'string'}]}), 'items', [now]],
      [{type: 'object', dependencies: {a: ['b']}}, 'dependencies', [now]],
      [object({type: 'string', nullable: true}), 'nullable', [old, now]],
      [object({type: 'number', minimum: 1, exclusiveMinimum: true}), 'exclusiveMinimum', [old, now]],
      [{$ref: '#/x/a', x: {a: {type: 'object', dependencies: {a: ['b']}}}}, 'dependencies', [now]],
      // What such a $ref leads to is only a schema because of that
      [
        {
          $id: 'http://a.b/c',
          type: 'object',
          properties: {a: {$ref: 'http://a.b/c#/x/a'}},
          x: {a: {type: 'array', items: [{type: 'string'}]}},
        },
        'items',
        [now],
      ],
      // Draft 3 allows a name in place of a list
      [{type: 'object', dependencies: {a: 'b'}}, 'dependencies', [old, now]],
      [{type: 'object', properties: {a: {type: 'string'}}, required: 'a'}, 'required', [old, now]],
      // In 2019-09, `contains` says nothing about which items are evaluated
      [
        {
          $schema: 'https://json-schema.org/draft/2019-09/schema',
          ...object({type: 'array', contains: {const: 'a'}, unevaluatedItems: false}),
        },
        'unevaluatedItems',
        [old, now],
      ],
      // Later drafts have no `divisibleBy`, so nobody reads it
      [object({type: 'number', divisibleBy: 2}), 'divisibleBy', [old, now]],
      [{$schema: DRAFTS[now], ...object({type: 'number', divisibleBy: 2})}, '', []],
      // A property that is called like a keyword, and data
      [object({type: 'array', items: {type: 'string'}}), '', []],
      [{type: 'object', properties: {prefixItems: {type: 'string'}, id: {type: 'string'}}}, '', []],
      [object({const: {nullable: true}, default: {items: []}}), '', []],
    ]
    for (const [schema, keyword, failing] of cases) {
      for (const target of [old, now]) {
        const converted = convert(schema, target)
        if (failing.includes(target)) {
          await expect(converted).rejects.toThrow(
            `The JSON Schema of Root isn't available as "${target}": that draft lacks "${keyword}", or reads it in another way`,
          )
        } else {
          expect(await converted).toMatchObject({...schema, $schema: DRAFTS[target as 'draft-07']})
        }
      }
    }
    for (const target of ['openapi-3.0', 'draft-04', 'constructor']) {
      await expect(convert(PERSON, target)).rejects.toThrow(
        `The JSON Schema of Person isn't available as "${target}", only as "draft-07" or "draft-2020-12"`,
      )
    }
  })

  test('without the id of draft 4, unless a $ref needs it', async () => {
    const schema = {id: 'http://a.b/person', type: 'object', properties: {a: {type: 'string'}}}
    const {id, ...others} = schema
    expect(await convert(schema, 'draft-07')).toEqual({$schema: DRAFTS['draft-07'], ...others})
    const properties = {a: {$ref: `${id}#/definitions/A`}}
    const used = {...schema, $schema: 'http://json-schema.org/draft-04/schema#', properties, definitions: {A: {}}}
    await expect(convert(used, 'draft-07')).rejects.toThrow('that draft lacks "id"')
  })

  test('and only then does it need a name of its own in the file', async () => {
    const bannerComment = "import {convertible} from './cars.js'"
    await expect(generate(PERSON, {bannerComment})).resolves.toContain('Person')
    await expect(generate(PERSON, {bannerComment, exportSchema: true})).rejects.toThrow('"convertible"')
  })

  test('with what $refs to other files lead to', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'json2ts-tools-'))
    try {
      writeFileSync(join(directory, 'city.json'), '{"title": "City", "type": "string", "minLength": 1}')
      const schema = {type: 'object', properties: {city: {$ref: 'city.json'}}}
      const converted = await convert(schema, 'draft-2020-12', {cwd: directory})
      expect(converted.properties).toEqual({city: {$ref: '#/definitions/city'}})
      expect(converted.definitions.city).toEqual({title: 'City', type: 'string', minLength: 1})
    } finally {
      rmSync(directory, {recursive: true, force: true})
    }
  })

  test('also if types have the names that this needs', async () => {
    const titles = ['ConvertibleValidator', 'Validator', 'Error', 'JSON', 'Object', 'RootSchema']
    const properties = Object.fromEntries(
      titles.map((title, i) => [`p${i}`, {title, type: 'object', properties: {[title]: {type: 'string'}}}]),
    )
    const code = await generate({type: 'object', properties}, {exportSchema: true})
    expect(typeErrorsIn({code})).toEqual([])
    const {Root}: any = loadValidators(code)
    expect(Root['~standard'].jsonSchema.input({target: 'draft-07'}).properties).toEqual(properties)
  })

  test('and libraries know the type of the data from it', async () => {
    for (const exportSchema of [true, 'ajv'] as const) {
      const code = (await generate(PERSON, {exportSchema})).replace(/^import type .*$/m, 'type JSONSchemaType<T> = T')
      const use = `tool(Person, input => [input.name satisfies string, input satisfies Person])
export const name: string = infer(Person).name
`
      expect(typeErrorsIn({use: code + TOOL + use})).toEqual([])
      expect(typeErrorsIn({use: `${code}${TOOL}tool(Person, input => input.nmae)`}).join()).toContain(
        "'nmae' does not exist",
      )
      expect(typeErrorsIn({use: `${code}${TOOL}tool(Address, () => {})`}).join()).toContain('jsonSchema')
    }
  })
})

suite('formats', () => {
  const [draft7, draft2020] = [
    'http://json-schema.org/draft-07/schema#',
    'https://json-schema.org/draft/2020-12/schema',
  ]
  const values = ['2026-12-30', '2026-02-30', 'yesterday', 1]
  const right = ['2026-12-30', 1]

  // (test/conformance/validators.js has the official test cases)
  test('are checked in the drafts that want them to be, or as the option says', async () => {
    const date = {format: 'date'}
    expect(await valid(date, values)).toEqual(right)
    expect(await valid({$schema: draft7, ...date}, values)).toEqual(right)
    expect(await valid({$schema: draft2020, ...date}, values)).toEqual(values)
    expect(await valid({$schema: draft2020, ...date}, values, {validateFormats: true})).toEqual(right)
    expect(await valid(date, values, {validateFormats: false})).toEqual(values)
    expect(await valid({format: 'toString'}, ['a'])).toEqual(['a'])
  })

  test('are up to the draft of the main schema in a file without a $schema', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'formats-'))
    try {
      writeFileSync(join(directory, 'mail.json'), '{"title": "Mail", "type": "string", "format": "email"}')
      const main = {title: 'Main', type: 'object', properties: {a: {$ref: 'mail.json'}}}
      const values = [{a: 'x'}]
      expect(await valid({$schema: draft2020, ...main}, values, {cwd: directory})).toEqual(values)
      expect(await valid({$schema: draft7, ...main}, values, {cwd: directory})).toEqual([])

      // One schema for which the format counts, and one for which it doesn't, are two
      const Id = (more: object) => ({
        title: 'Id',
        type: 'object',
        properties: {a: {type: 'string', format: 'date', ...more}},
      })
      writeFileSync(join(directory, 'id.json'), JSON.stringify({$schema: draft2020, ...Id({minLength: 20})}))
      const properties = {y: {$ref: 'id.json'}, x: Id({})}
      const found = await validatorsOf({$schema: draft7, type: 'object', properties}, {cwd: directory})
      expect(found.Id).toBeUndefined()
    } finally {
      rmSync(directory, {recursive: true})
    }
  })

  test('take what is seldom seen, but right', async () => {
    const uris = ['http://[1:2:3:4:5:6:7::]/', 'http://[::2:3:4:5:6:7:8]/', `data:image/png;base64,${'A'.repeat(2e7)}`]
    expect((await valid({format: 'uri'}, uris)).length).toBe(3)
    const mails = ['a@[IPv6:1:2:3:4:5:6:7::]']
    expect(await valid({format: 'email'}, mails)).toEqual(mails)
    const tooLong = ['1:2:3:4:5:6:7:8:9', '1:2:3:4:5:6:7:8:', '1:2:3:4:5:6:7:8:1.2.3.4', '1:2:3:4:5:6:7:8::']
    const hosts = tooLong.map(_ => `http://[${_}]/`)
    expect(await valid({format: 'uri'}, hosts)).toEqual([])
    expect(
      await valid(
        {format: 'email'},
        tooLong.map(_ => `a@[IPv6:${_}]`),
      ),
    ).toEqual([])
    // (draft 3 has no time zone there)
    const $schema = 'http://json-schema.org/draft-03/schema#'
    expect(await valid({$schema, format: 'time'}, ['12:00:00'])).toEqual(['12:00:00'])
  })

  test('are checked beside other keywords', async () => {
    expect(await valid({anyOf: [{format: 'date'}, {const: 'yesterday'}]}, values)).toEqual([
      '2026-12-30',
      'yesterday',
      1,
    ])
    expect(await valid({type: 'string', nullable: true, format: 'date'}, [...values, null])).toEqual([
      '2026-12-30',
      null,
    ])
    const definitions = {Text: {type: 'string'}}
    expect(await valid({$ref: '#/definitions/Text', format: 'date', definitions}, values)).toEqual(['2026-12-30'])
  })

  test('a comment says if they are not checked, unless that was asked for', async () => {
    const compiled = (schema: object, options?: Partial<Options>) =>
      compile(schema, 'A', {validators: true, ...options})
    const newer = {$schema: draft2020, type: 'string', format: 'date'}
    expect(await compiled(newer)).toContain("// Formats, such as date, aren't checked")
    for (const code of [
      await compiled(newer, {validateFormats: false}),
      await compiled(newer, {validateFormats: true}),
      await compiled({...newer, format: 'color'}),
      await compiled({type: 'string', format: 'date'}),
    ]) {
      expect(code).not.toContain('// Formats')
    }
  })

  test('make two schemas with one type differ', async () => {
    const Id = {title: 'Id', type: 'object', properties: {a: {type: 'string', format: 'uuid'}}}
    const other = {...Id, properties: {a: {type: 'string', format: 'email'}}}
    const code = await compile({type: 'object', properties: {x: Id, y: other}}, 'Root', {validators: true})
    expect(code).toMatch(/No validator for Id|export const Id1/)
  })
})

suite('long lists', () => {
  const names = Array.from({length: 120}, (_, i) => `p${i}`)
  const all = Object.fromEntries(names.map(_ => [_, 1]))

  test('of items, required properties and dependencies', async () => {
    const items = names.map((_, i) => (i % 2 ? {type: 'string'} : {type: 'number'}))
    const good = names.map((_, i) => (i % 2 ? '' : 1))
    const bad = [...good.slice(0, 119), 1]
    expect(await valid({type: 'array', items}, [good, bad, [1], [1, 1]])).toEqual([good, [1]])
    expect((await rootOf({type: 'array', items})).errors(bad)).toEqual([{message: 'must be a string', path: [119]}])

    const {p119: _, ...most} = all
    expect(await valid({type: 'object', required: names}, [all, most])).toEqual([all])
    const dependentRequired = Object.fromEntries(names.map((_, i) => [_, [names[(i + 1) % 120]]]))
    expect(await valid({type: 'object', dependentRequired}, [all, most, {}])).toEqual([all, {}])
    const dependentSchemas = {p110: {}}
    expect(await valid({type: 'object', dependentRequired, dependentSchemas}, [{p110: 1}])).toEqual([])
  })

  test('make no function so long that TypeScript takes minutes for it', async () => {
    const text = {type: 'string', minLength: 1}
    const object = {type: 'object', properties: Object.fromEntries(names.slice(0, 30).map(_ => [_, text]))}
    const patternProperties = Object.fromEntries(names.map(_ => [`^${_}$`, object]))
    const code = await generate({type: 'object', patternProperties})
    const lengths = code.split(/^function /m).map(_ => _.split('\n').length)
    expect(Math.max(...lengths)).toBeLessThan(5000)
    expect(await valid({type: 'object', patternProperties}, [{p119: {p1: 'a'}}, {p119: {p1: ''}}])).toHaveLength(1)
  })
})

suite('errors', () => {
  test('do not call a key unknown if a union that knows it failed', async () => {
    const root = await rootOf({
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'object',
      properties: {x: {}, y: {type: 'string'}},
      anyOf: [
        {properties: {a: {type: 'string'}}, required: ['a']},
        {properties: {b: {}, c: {}}, required: ['b', 'c']},
      ],
      unevaluatedProperties: false,
    })
    expect(root.errors({x: 'x', a: 1}).map(_ => _.path)).toEqual([['a']])
    expect(root.errors({a: '', d: 1, x: 1})).toEqual([{message: 'is not allowed', path: ['d']}])
  })

  test('list an unknown key also beside another error', async () => {
    const root = await rootOf({
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'object',
      properties: {x: {type: 'string'}},
      anyOf: [
        {properties: {a: {}}, required: ['a']},
        {properties: {b: {}}, required: ['b']},
      ],
      unevaluatedProperties: false,
    })
    expect(root.errors({a: 'a', x: 1, zzz: 1}).map(_ => _.path)).toEqual([['x'], ['zzz']])
  })

  test('say what a format wants', async () => {
    const root = await rootOf({type: 'object', properties: {born: {type: 'string', format: 'date'}}})
    expect(root.errors({born: 'yesterday'})).toEqual([{message: 'must be a date, such as 2026-12-30', path: ['born']}])
  })

  test('blame no key that the right kind, number or list would allow', async () => {
    const $schema = 'https://json-schema.org/draft/2020-12/schema'
    const root = await rootOf({
      $schema,
      type: 'object',
      properties: {kind: {enum: ['a', 'b']}, x: {type: 'string'}},
      required: ['kind'],
      allOf: ['a', 'b'].map(kind => ({
        if: {properties: {kind: {const: kind}}, required: ['kind']},
        then: {properties: {[`size${kind}`]: {}}},
      })),
      unevaluatedProperties: false,
    })
    expect(root.errors({kind: 'A', sizea: 1}).map(_ => _.path)).toEqual([['kind']])
    expect(root.errors({kind: 'a', sizeb: 1}).map(_ => _.path)).toEqual([['sizeb']])
    expect(root.is({kind: 'a', sizea: 1})).toBe(true)
    const list = await rootOf({$schema, contains: {type: 'number'}, unevaluatedItems: false})
    expect(list.errors(['1']).map(_ => _.path)).toEqual([[]])
    expect(list.errors([1, '1']).map(_ => _.path)).toEqual([[1]])
    const dependent = await rootOf({
      $schema,
      type: 'object',
      required: ['card'],
      properties: {card: {}},
      dependentSchemas: {card: {properties: {address: {}}}},
      unevaluatedProperties: false,
    })
    expect(dependent.errors({address: 1}).map(_ => _.path)).toEqual([['card']])
  })

  test('blame no member if several are as close, in any order', async () => {
    const members = [['a'], ['b'], ['c', 'd']].map(required => ({type: 'object', required}))
    for (const anyOf of [members, [...members].reverse()]) {
      expect((await rootOf({anyOf})).errors({})).toEqual([{message: 'matches none of the allowed forms', path: []}])
    }
  })

  test('say so if a value is nested too deeply', async () => {
    const root = await rootOf({type: 'array', items: {$ref: '#'}})
    const deep = JSON.parse('['.repeat(200_000) + ']'.repeat(200_000))
    expect(root.is(deep)).toBe(false)
    expect(root.errors(deep)).toEqual([{message: 'is too long or nested too deeply to check', path: []}])
    expect(() => root.parse(deep)).toThrow('The value is too long or nested too deeply')
    expect(root.is([[]])).toBe(true)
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

  test('schemas count as equal whatever is only said about them, but not if one needs other properties', async () => {
    const things = (A: object, B: object) => ({
      type: 'object',
      properties: {a: {title: 'Thing', ...A}, b: {title: 'Thing', ...B}},
      definitions: {N: {type: 'string', minLength: 1}},
    })
    const thing = {
      type: 'object',
      properties: {x: {$ref: '#/definitions/N', nullable: true}, y: {type: 'string', title: 'Y', default: 'y'}},
      required: ['x', 'y'],
    }
    const other = {...thing, properties: {...thing.properties, y: {type: 'string'}}, required: ['y', 'x']}
    expect((await validatorsOf(things(thing, other))).Thing?.is({x: '', y: ''})).toBe(false)
    const needs = (name: string) => ({
      type: 'object',
      dependentRequired: {...Object.fromEntries(Array.from('abcdef', _ => [_, ['x']])), id: [name]},
    })
    const {Thing} = await validatorsOf(things(needs('p'), needs('q')))
    expect(Thing === undefined || (Thing.is({id: 1, p: 1}) && !Thing.is({id: 1, q: 1}))).toBe(true)
    expect(await generate(things(needs('p'), needs('q')))).toMatch(/No validator for Thing: |"Thing1"/)
  })

  test('none if the type is narrower than the schema, or the schema than the definition', async () => {
    const member = {title: 'Item', anyOf: [{type: 'number'}, {type: 'string'}]}
    const narrowed = await generate({type: 'number', anyOf: [member, {type: 'integer'}]})
    expect(narrowed).toContain('export type Item = number')
    expect(narrowed).toContain('// No validator for Item: ')
    const Thing = {type: 'object', properties: {q: {type: 'string'}}}
    const used = await validatorsOf({
      type: 'object',
      properties: {b: {$ref: '#/definitions/Thing', minProperties: 2}},
      definitions: {Thing},
    })
    expect(used.Thing?.is({q: 'b'}) ?? true).toBe(true)
    const unique = {uniqueItems: true, format: 'set'}
    // A definition that adds to one with a similar name has its own, and so has one with nothing to check beside its $ref
    const definitions = {
      UserV1: {...Thing},
      UserV2: {$ref: '#/definitions/UserV1', required: ['q']},
      人: {...Thing},
      社員: {$ref: '#/definitions/人', required: ['q']},
      Same: {...Thing},
    }
    const properties = {
      ...Object.fromEntries(['UserV1', 'UserV2', '人', '社員'].map(_ => [`${_}x`, {$ref: `#/definitions/${_}`}])),
      same: {$ref: '#/definitions/Same', additionalProperties: true, format: 'x'},
    }
    const others = await validatorsOf({type: 'object', properties, definitions: structuredClone(definitions)})
    expect(Object.keys(others)).toEqual(expect.arrayContaining(['UserV2', '社員', 'Same']))
    expect(others.UserV2.is({})).toBe(false)
    // But one that takes over the title of the other has no name of its own
    const titled = await validatorsOf({
      type: 'object',
      properties: {a: {$ref: '#/definitions/StrictThing'}, tags: {$ref: '#/definitions/Tags', ...unique}},
      definitions: {
        Thing: {title: 'Thing', ...Thing},
        StrictThing: {$ref: '#/definitions/Thing', minProperties: 2},
        Tags: {type: 'array', items: {type: 'string'}},
      },
    })
    expect(titled.Thing?.is({q: 'b'}) ?? true).toBe(true)
    expect(titled.Tags?.is(['a', 'a']) ?? true).toBe(true)
    // (and one that is called almost the same does)
    const Address = {title: 'Address', ...Thing}
    const Address2 = {$ref: '#/definitions/Address', required: ['q']}
    const numbered = await validatorsOf({
      type: 'object',
      properties: {a: {$ref: '#/definitions/Address'}, b: {$ref: '#/definitions/Address2'}},
      definitions: {Address, Address2},
    })
    expect(numbered.Address2.is({})).toBe(false)
  })

  test('recursive types with similar names', async () => {
    const node = {anyOf: [{type: 'string'}, {type: 'array', items: {$ref: '#/definitions/Node'}}]}
    const definitions = {
      Node: node,
      Node_: {anyOf: [{type: 'number'}, {type: 'array', items: {$ref: '#/definitions/Node_'}}]},
    }
    const properties = {a: {$ref: '#/definitions/Node'}, b: {$ref: '#/definitions/Node_'}}
    const root = await rootOf({type: 'object', properties, definitions})
    expect([{a: ['a'], b: [1]}, {a: [1]}, {b: ['b']}].map(root.is)).toEqual([true, false, false])
  })

  test('an enum has none, and the file says why', async () => {
    expect(await generate({title: 'Color', enum: ['r', 'g'], tsEnumNames: ['Red', 'Green']})).toContain(
      '// No validator for Color: an enum is a value already, so the name is taken',
    )
  })

  test('what the banner imports', async () => {
    const schema = {type: 'array', uniqueItems: true, items: {enum: [...'abcdefghijk']}}
    const code = await generate(schema, {bannerComment: "// a size\nimport {Set, z} from 'size'"})
    expect(code).toContain('new globalThis.Set<any>(')
    expect(code).not.toMatch(/new Set\b/)
    await generate(schema, {
      bannerComment: "import * as size1 from 'a'; import {size as sizeOf} from 'lodash'\nsize1.size",
    })
    await expect(generate(schema, {bannerComment: "import {validator} from 'a'"})).rejects.toThrow(
      `can't have the name "validator"`,
    )
  })

  test('a type called Math', async () => {
    const schema = {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      $defs: {m: {title: 'Math', type: 'string'}},
      anyOf: [{prefixItems: [{$ref: '#/$defs/m'}]}, {items: {type: 'number'}}],
      unevaluatedItems: false,
    }
    expect((await rootOf(schema)).is(['a'])).toBe(true)
    expect((await rootOf(schema)).is(['a', 'b'])).toBe(false)
  })

  test('one type of several schemas, of which one is only a copy', async () => {
    const code = await generate({
      properties: {
        a: {type: 'string', anyOf: [{title: 'Code', minLength: 5}, {maxLength: 2}]},
        b: {anyOf: [{title: 'Code', type: 'string', pattern: '^x'}, {type: 'number'}]},
      },
    })
    expect(code).toContain('// No validator for Code: ')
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
      await expect(withType(`string${text}`)).rejects.toThrow('is not a type that the option validators takes')
      await expect(withType(`string }\n${text}`)).rejects.toThrow('is not a type that the option validators takes')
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
    // Not only in a circle
    const chain = Array.from({length: 40}, (_, i) => [
      `d${i}`,
      {allOf: [1, 2].map(() => ({$ref: `#/definitions/d${i + 1}`}))},
    ])
    const definitions = {...Object.fromEntries(chain), d40: {type: 'object', properties: {a: {type: 'string'}}}}
    const $schema = 'https://json-schema.org/draft/2019-09/schema'
    const $ref = '#/definitions/d0'
    expect(await valid({$schema, $ref, definitions}, [{}, {a: 1}, 'a'])).toEqual([{}])
    const d40 = {anyOf: [definitions.d40, {properties: {b: {}}}]}
    const closed = {$schema, $ref, unevaluatedProperties: false, definitions: {...definitions, d40}}
    expect(await valid(closed, [{}, {a: 'a'}, {b: 1}, {c: 1}])).toEqual([{}, {a: 'a'}, {b: 1}])
    // What is remembered for that is only for one call
    const json = {anyOf: [{type: 'string'}, {type: 'object', additionalProperties: {$ref: '#/definitions/Json'}}]}
    const holder = await rootOf({
      type: 'object',
      properties: {data: {$ref: '#/definitions/Json'}},
      definitions: {Json: json},
    })
    const mutable: {data: Record<string, unknown>} = {data: {a: {b: 'b'}}}
    for (let i = 0; i < 10_000; i++) {
      holder.is(mutable)
    }
    for (const length of [9_996, 9_997, 9_998, 9_999, 10_000]) {
      const data: Record<string, unknown> = Object.fromEntries(Array.from({length}, (_, i) => [i, '']))
      expect(holder.is({data})).toBe(true)
      data[length - 1] = 1
      data[length] = ''
      expect(holder.is({data})).toBe(false)
    }
    mutable.data.a = {b: null}
    expect(holder.is(mutable)).toBe(false)
    // A long list
    const unique = await rootOf({uniqueItems: true})
    expect(unique.is(Array.from({length: 50_000}, (_, id) => ({id})))).toBe(true)
  }, 20_000)
})

suite('isOneType', () => {
  test('takes simple types, and nothing that TypeScript could take for a statement', () => {
    const types = [
      "import('./x').Foo<A>['b'][]",
      "| 'a'\n  | 'b;'\n  | -1",
      'A & (B | C)[] | "\\n"',
      'Map<\n  string,\n  number\n>',
      '(x: string, y?: A, ...z: B[]) => void',
      '(string) => string',
      'new () => X',
      '`first line\n  ${string}\nthird`',
      '`${`a${string}`}`',
      '{\n  a: 1\n  b(): void\n}',
      'readonly string[]',
      'keyof typeof a.b',
      '{toString(): string; valueOf: () => number}',
      '{[K in keyof T]?: T[K]}',
      '{\n  [key: string]: unknown\n  readonly a?: 1,\n  new: 2, "b-c": 3; readonly: 4}',
      '[first: string, second?: number, ...rest: A[]]',
      '[string, number?, ...A[]]',
    ]
    // (each of these was code that ran, or a syntax error)
    const others = [
      ...['', ' ', '// x', 'string)', '(string', 'string /* x', '"\\', '`${evil'],
      ...['string; evil()', 'string\nevil()', 'string evil()', 'evil()', 'string |\n evil()', '{} evil()'],
      ...['string /*\n*/ evil()', 'string // \u2028evil()', "`${'`'}`;evil()//'", '"a\n";evil()', 'A = evil()'],
      ...['A\n<T>evil()', 'A\n[evil()]', 'A\n(evil())', 'A\n`${evil()}`', 'A\n+evil()', 'A\n/evil/'],
      ...['Array<string>(evil())', '(string; evil())', '(string /*)', '{a: string /*}', '{a = evil()}'],
      ...['(a = evil()) => 1', 'A ? evil() : 1', 'if', 'A >\nevil()', 'string<0>[evil]', 'any.a', 'A²B', 'A.\nB'],
      ...['{-readonly [a: string]: A}', '{a: 1; [K in A]: B}', '{[K in A]: B; a: 1}', 'intrinsic[A]', 'this<A>'],
      ...['A extends B ? C : D', '<T>() => T', 'infer A', 'A<>', '[a: A?]', '{a?\n(): A}', '{get a(): A}'],
      ...['https://evil/x.js', '//evil/x.js', '/x.js', 'data:text/javascript,evil()'].map(_ => `import("${_}").A`),
      ...['import("./x")', 'A // x', 'A /* x */ | B', "`it's`", '`//`'],
    ]
    expect(types.filter(_ => !isOneType(_))).toEqual([])
    expect(others.filter(isOneType)).toEqual([])
  })

  test('takes no text that TypeScript has an error in', () => {
    const TOKENS = [
      ...['A', 'B', 'Array', 'string', 'any', 'object', 'undefined', 'null', 'void', 'this', 'intrinsic', '²', 'é'],
      ...['(', ')', '()', '<', '>', '[', ']', '{', '}', '=>', '|', '&', '?', ':', ',', ';', '=', '.', '...', '-'],
      ...['\n', '\n', '\n', '\r', '\t', '\u2028', ' ', '/*', '*/', '//', '`', '${', '"x"', "'y'", '0', '1.5', '[]'],
      ...['new', 'typeof', 'import', 'extends', 'is', 'asserts', 'keyof', 'infer', 'readonly', 'abstract', 'unique'],
      ...['function', 'in', 'as', 'get', 'set', 'static', '[K in A]', '(a: A)', '<A>'],
    ]
    const TYPES = [
      ...['Map<A, B>', '(a: A, b?: B) => C', '{a: A; b(): B}', '{readonly [k: string]: A, "b"?: B\n c: C}', 'A[]["b"]'],
      ...['[a: A, B?, ...C[]]', '`x${A}y`', "import('./x').A<B>", 'typeof a.b', '{[K in A]: B}', 'A & (B | "x") | -1'],
    ]
    let seed = 1
    const below = (n: number) => {
      seed = (seed * 48271) % 2147483647
      return seed % n
    }
    const pick = (list: string[]) => list[below(list.length)]
    const seen = new Set<string>()
    for (let i = 0; i < 60_000; i++) {
      const parts = pick(TYPES).split(/(\W)/).filter(Boolean)
      for (let changes = 1 + below(3); changes; changes--) {
        parts.splice(below(parts.length + 1), below(2), pick(TOKENS), pick(['', ' ']))
      }
      seen.add(parts.join(''))
    }
    const taken = [...seen].filter(isOneType)
    expect(taken.length).toBeGreaterThan(3000)
    const wrong = taken.filter(text => {
      const code = `export type T = ${text}\nexport interface I {\n  a?: ${text}\n  b: 1\n}\n`
      const {diagnostics, outputText} = ts.transpileModule(code, {
        compilerOptions: {module: ts.ModuleKind.ESNext, removeComments: true, target: ts.ScriptTarget.ESNext},
        reportDiagnostics: true,
      })
      return diagnostics?.length || outputText.replace('export {};', '').trim()
    })
    expect(wrong).toEqual([])
  })

  test('takes no text that ends up as an error in the output', async () => {
    const TEXTS = [
      '`a${"b"}c`',
      "'//'",
      '"/*"',
      "'\\''",
      '(a: A) => B',
      'keyof A',
      'A | B',
      '{a: "`"\nb: C}',
      'readonly A[]',
    ]
    for (const [i, tsType] of TEXTS.entries()) {
      const other = {tsType: TEXTS[(i + 1) % TEXTS.length]}
      const list = {type: 'array', items: {allOf: [{type: 'array', items: {tsType}}, {allOf: [other, {tsType}]}]}}
      const code = await generate({type: 'object', properties: {list, one: {anyOf: [{tsType}, other]}}})
      expect(ts.transpileModule(code, {reportDiagnostics: true}).diagnostics).toEqual([])
    }
  })
})
