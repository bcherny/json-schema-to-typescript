import {describe, expect, test} from 'bun:test'
import {mkdtempSync, rmSync, writeFileSync} from 'fs'
import {tmpdir} from 'os'
import {join} from 'path'
import {compileAll, Options} from '../src'
import {hasOnly} from './e2eCases'
import {loadValidators} from './loadValidators'

const suite = hasOnly() ? describe.skip : describe

type Schemas = Parameters<typeof compileAll>[0]

const compile = (schemas: Schemas, options: Partial<Options> = {}) =>
  compileAll(schemas, {additionalProperties: false, bannerComment: '', ...options})

const object = (properties: object, rest: object = {}) => ({type: 'object', properties, ...rest}) as object

const CITY = object({city: {type: 'string'}})

/** The names of the types, sorted */
const namesIn = (types: string) => [...types.matchAll(/^export (?:interface|type) (\S+)/gm)].map(_ => _[1]).sort()

suite('compileAll', () => {
  test('names types after their keys, and lets schemas refer to each other by those', async () => {
    expect(
      await compile({
        Person: object({home: {$ref: 'Address'}}, {title: 'Input'}),
        Address: object({city: {type: 'string'}}, {title: 'Input', $id: 'https://example.com/input.json'}),
      }),
    ).toBe(`export interface Person {
  home?: Address;
}
export interface Address {
  city?: string;
}
`)
  })

  test('takes keys that are names of files, or have dots or slashes', async () => {
    const files = await compile({'person.json': object({home: {$ref: 'address.json'}}), 'address.json': CITY})
    expect(namesIn(files)).toEqual(['Address', 'Person'])
    expect(files).toContain('home?: Address;')
    const events = await compile({'user.created': CITY, 'user.deleted': object({id: {}}), '404': {type: 'number'}})
    expect(namesIn(events)).toEqual(['NoName', 'UserCreated', 'UserDeleted'])
    const tools = await compile({'github/create': CITY, 'linear/create': object({id: {}}), 'a b#c?d%': {type: 'null'}})
    expect(namesIn(tools)).toEqual(['ABCD', 'GithubCreate', 'LinearCreate'])
    const clash = await compile({'user.created': CITY, user_created: object({id: {}})})
    expect(namesIn(clash)).toEqual(['UserCreated', 'UserCreated1'])
  })

  test('has a shared type once, and names different ones after their schemas', async () => {
    const withKind = (kind: object) =>
      object({kind: {$ref: '#/$defs/Kind'}, at: {$ref: '#/$defs/Address'}}, {$defs: {Kind: kind, Address: CITY}})
    const types = await compile({Person: withKind({enum: ['a']}), Order: withKind({enum: ['b']})})
    expect(namesIn(types)).toEqual(['Address', 'Order', 'OrderKind', 'Person', 'PersonKind'])
  })

  test('takes a schema that is only a $ref', async () => {
    const Node = object({next: {$ref: '#/definitions/Node'}})
    const types = await compile({
      List: {$ref: '#/definitions/Node', definitions: {Node}},
      Same: {$ref: 'List'},
      Id: {type: 'string', title: 'The id'},
      Order: object({id: {$ref: 'Id'}, list: {$ref: 'List'}}),
    })
    expect(types).toContain('export type Same = List;')
    expect(types).toContain('export type Id = string;')
    expect(types).toContain('id?: Id;')
    expect(types).toContain('list?: List;')
  })

  test('finds a schema by its $id, and files from cwd', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'compile-all-'))
    try {
      writeFileSync(join(directory, 'address.json'), JSON.stringify(CITY))
      const schemas = {
        a: object({b: {$ref: 'https://example.com/b'}, home: {$ref: 'address.json'}}),
        b: object({c: {type: 'string'}}, {$id: 'https://example.com/b'}),
      }
      const types = await compile(schemas, {cwd: directory})
      expect(namesIn(types)).toEqual(['A', 'Address', 'B'])
      expect(types).toContain('b?: B;')
    } finally {
      rmSync(directory, {recursive: true})
    }
  })

  test('takes a URL as cwd', async () => {
    const read = ({url}: {url: string}) => {
      expect(url).toBe('https://example.com/v1/address.json')
      return JSON.stringify(CITY)
    }
    const $refOptions = {resolve: {http: {read}}}
    const schemas = {'my person': object({home: {$ref: 'address.json'}, pet: {$ref: 'Pet'}}), Pet: CITY}
    const types = await compile(schemas, {cwd: 'https://example.com/v1', $refOptions})
    expect(namesIn(types)).toEqual(['Address', 'MyPerson', 'Pet'])
  })

  test('keeps schemas with the same title and shape apart', async () => {
    const Id = {type: 'string', title: 'Id'} as const
    const types = await compile({
      Order: object({user: {$ref: 'UserId'}, id: {$ref: 'OrderId'}, a: {$ref: 'E1'}, b: {$ref: 'E2'}}),
      UserId: Id,
      OrderId: Id,
      E1: {title: 'E', enum: ['a'], tsEnumNames: ['A']} as object,
      E2: {title: 'E', enum: ['a'], tsEnumNames: ['A']} as object,
    })
    expect(types).toContain('  user?: UserId;\n  id?: OrderId;\n  a?: E1;\n  b?: E2;\n')
    expect([...types.matchAll(/enum (\w+)/g)].map(_ => _[1])).toEqual(['E1', 'E2'])
  })

  test('has the same defaults as the rest: a type for each definition, and any property for none listed', async () => {
    const schemas = {
      Person: object({}, {definitions: {Color: {enum: ['red']}, Bad: {type: 'strng'}}}),
      Order: object({by: {$ref: 'Person'}}, {definitions: {Color: {enum: ['blue']}}}),
    }
    const types = `export interface Person {
  [k: string]: unknown;
}
export interface Order {
  by?: Person;
}
`
    const colors = 'export type PersonColor = "red";\nexport type OrderColor = "blue";\n\n'
    expect(await compile(schemas)).toBe(colors + types)
    expect(await compile(schemas, {unreachableDefinitions: false})).toBe(types)
    await expect(compile(schemas, {unreachableDefinitions: true})).rejects.toThrow('"strng" (at key "Bad"')
  })

  test.each([undefined, '/tmp/x', 'https://example.com/v1'])('finds any name, with %p as cwd', async cwd => {
    const names = ['github/address', 'https://example.com/b.json', 'user:created', 'a@b+c,d', 'é x', 'x%y', 'App\\User']
    for (const external of [true, false]) {
      for (const from of ['Main', 'github/create', 'https://example.com/a.json']) {
        const properties = Object.fromEntries(names.map((_, i) => [`p${i}`, {$ref: _}]))
        const schemas = {...Object.fromEntries(names.map(_ => [_, CITY])), [from]: object(properties)}
        const $refOptions = {resolve: {external, http: false as const}}
        const types = await compile(schemas, {cwd, $refOptions, validators: true, exportSchema: true})
        const found = [...types.matchAll(/^  p\d\?: (\w+);$/gm)].map(_ => _[1])
        expect(found).toEqual(['Address', 'B', 'UserCreated', 'ABCD', 'EX', 'XY', 'AppUser'])
      }
    }
  })

  test('looks beside a schema first, as with files', async () => {
    const other = object({zip: {type: 'string'}})
    const schemas = {
      'v1/order.json': object({a: {$ref: 'address.json'}}),
      'v1/address.json': CITY,
      'address.json': other,
    }
    expect(await compile(schemas)).toContain('a?: V1Address;')
    const types = await compile({M: object({a: {$ref: 'C%23'}}), 'C#': CITY}, {cwd: 'file:///c:/x'})
    expect(types).toContain('a?: C;')
  })

  test('takes no two names that lead to one file, and shows no secrets in URLs', async () => {
    await expect(compile({'App\\User': CITY, 'App/User': {}})).rejects.toThrow('are the same name')
    const url = 'https://me:secret@example.com/pet.json?token=abc'
    expect(namesIn(await compile({[url]: CITY}))).toEqual(['Pet'])
    const two = await compile({[url]: CITY, 'https://b.com/pet.json': object({id: {}})})
    expect(namesIn(two)).toEqual(['BComPet', 'ExampleComPet'])
    const read = ({url}: {url: string}) => expect(url).toBe('https://example.com/owner.json') ?? '{}'
    const owned = object({owner: {$ref: 'owner.json'}, self: {$ref: url}})
    expect(await compile({[url]: owned}, {$refOptions: {resolve: {http: {read}}}})).toContain('self?: Pet;')
    const noSchema = compile({[url]: {$defs: {x: [] as any}} as object, M: object({a: {$ref: `${url}#/$defs/x`}})})
    expect(await noSchema.catch(String)).not.toMatch(/secret|abc/)
    const error = await compile({[url]: {type: 'nothing'} as object}).catch(String)
    expect(error).toContain('pet.json')
    expect(error).not.toMatch(/secret|abc/)
  })

  test('names types after their schemas in the same way with any cwd', async () => {
    const schemas = Object.fromEntries(
      ['my person', 'user:created', 'App\\User'].map((name, i) => [
        name,
        object({kind: {$ref: '#/$defs/Kind'}}, {$defs: {Kind: {enum: [i]}}}),
      ]),
    )
    for (const cwd of [undefined, 'https://example.com/v1']) {
      const types = await compile(schemas, {cwd})
      expect(namesIn(types).filter(_ => /Kind/.test(_))).toEqual(['AppUserKind', 'MyPersonKind', 'UserCreatedKind'])
    }
  })

  test('finds schemas without the options for files', async () => {
    const schemas = {
      Main: object({a: {$ref: 'B'}, c: {$ref: 'urn:example:c'}}),
      B: CITY,
      C: object({}, {$id: 'urn:example:c'}),
    }
    const ini = {order: 1, canParse: true, parse: () => ({})}
    for (const $refOptions of [
      {parse: {ini}},
      {resolve: {external: false}},
      {dereference: {externalReferenceResolution: 'root' as const}},
    ]) {
      const types = await compile(schemas, {cwd: '/tmp/x', $refOptions, validators: true})
      expect(types).toContain('  a?: B;\n  c?: C;\n')
    }
    const outside = compile({Main: object({a: {$ref: 'other.json'}})}, {$refOptions: {resolve: {external: false}}})
    await expect(outside).rejects.toThrow('resolve.external is off')
  })

  test('prefers what customName returns', async () => {
    const customName: Options['customName'] = _ => (_.title ? `My${_.title}` : undefined)
    const types = await compile({a: object({}, {title: 'Title'}), b: CITY}, {customName})
    expect(namesIn(types)).toEqual(['B', 'MyTitle'])
    const url = 'https://example.com/schemas/human.json'
    expect(namesIn(await compile({P: object({}, {$id: url})}, {customName: _ => _.$id}))).toEqual(['Human'])
    const byId = await compile({Person: object({}, {$id: 'Human'})}, {customName: _ => _.$id})
    expect(namesIn(byId)).toEqual(['Human'])
  })

  test('keeps the name of a schema that refers to one with a name', async () => {
    const Base = object({x: {type: 'string'}, y: {}}, {title: 'Base model'})
    const M = {$ref: 'Base', not: {required: ['x']}, description: 'About M'}
    expect(namesIn(await compile({Base, M, N: {$ref: 'Base'}}))).toEqual(['Base', 'M', 'N'])
    const customName: Options['customName'] = _ => (_.title ? `My${_.title}` : undefined)
    expect(namesIn(await compile({Base, N: {$ref: 'Base'}}, {customName}))).toEqual(['MyBaseModel', 'N'])
    const Node = object({next: {$ref: '#/definitions/Node'}}, {title: 'Node'})
    const root = {$ref: '#/definitions/Node', definitions: {Node}}
    expect(namesIn(await compile({Node: root}))).toEqual(['Node'])
    expect(namesIn(await compile({List: root}))).toEqual(['List', 'Node'])
  })

  test('works with validators and exportSchema, which keep the title', async () => {
    const schemas = {Person: object({home: {$ref: 'Address'}}, {title: 'Input', required: ['home']}), Address: CITY}
    const text = await compile(schemas, {validators: true, exportSchema: true})
    expect(text).toContain('export const PersonSchema')
    expect(text).toContain('title: "Input"')
    const {Person, Address} = loadValidators(text)
    expect(Person.is({home: {city: 'London'}})).toBe(true)
    expect(Person.errors({home: {city: 1}})).toEqual([{message: 'must be a string', path: ['home', 'city']}])
    expect(Address.is({city: 1})).toBe(false)
  })

  test("leaves the caller's schemas and options as they are, and reads them at once", async () => {
    const shared = {type: 'array', items: {type: 'string'}, minItems: 1}
    const schemas = {A: object({x: shared, y: shared}), B: object({x: shared})} as Schemas
    const before = JSON.stringify(schemas)
    const options = {formatTypes: {date: 'Date'}}
    const expected = await compile(schemas, options)
    const compiled = compile(schemas, options)
    options.formatTypes.date = 'Other'
    delete schemas.B
    expect(await compiled).toBe(expected)
    expect(JSON.stringify({...schemas, B: object({x: shared})})).toBe(before)
  })

  test('gives only the comment at the top for no schemas', async () => {
    expect(await compile({}, {bannerComment: '// Hi'})).toBe('// Hi\n')
  })

  test('says which schemas have mistakes', async () => {
    const wrong = {A: {type: 'strng'}, B: object({x: {$ref: 'Nope'}}), C: object({x: {$ref: '#/definitions/x'}})}
    const {message} = await compile(wrong as unknown as Schemas).catch(_ => _)
    expect(message).toContain('"strng"')
    expect(message).toMatch(/Nope", which a \$ref leads to.*\(in B\)/)
    expect(message).toContain('"#/definitions/x"')
    expect(message).toContain('(in C)')
  })

  test.each<[unknown, string]>([
    [[{}], 'such as {Person: {…}}, and this is a list.'],
    [{type: 'object', properties: {}}, '"type" is not a JSON Schema: a schema is an object or a boolean'],
    [{A: null}, '"A" is not a JSON Schema'],
    [{A: {}, './A': {}}, '"A" and "./A" are the same name'],
    [{Api: {openapi: '3.1.0', info: {title: 'A', version: '1'}, paths: {}}}, '"Api" is an OpenAPI document'],
  ])('refuses %j', async (schemas, message) => {
    expect(compile(schemas as Schemas)).rejects.toThrow(message)
  })
})
