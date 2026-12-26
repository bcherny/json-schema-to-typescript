import {describe, expect, test} from 'bun:test'
import {compile, JSONSchema, Options} from '../src'

/** Each declaration of `schema`'s output, by name: its lines, in alphabetical order */
async function typesOf(schema: object, options: Partial<Options> = {}): Promise<Record<string, string[]>> {
  const output = await compile(schema as JSONSchema, 'config', {
    additionalProperties: false,
    bannerComment: '',
    format: false,
    ...options,
  })
  return Object.fromEntries(
    output
      .split(/^(?=export |\/\*\*)/m)
      .filter(_ => _.startsWith('export'))
      .map(_ => [/^export (?:const )?\w+ ([^\s{]+)/.exec(_)![1], _.trim().split('\n').sort()]),
  )
}

async function namesOf(schema: object, options?: Partial<Options>): Promise<string[]> {
  return Object.keys(await typesOf(schema, options)).sort()
}

const object = (property: string, more: object = {}) => ({
  type: 'object',
  properties: {[property]: {type: 'string'}},
  ...more,
})
const address = (property: string) => object(property, {title: 'Address'})

describe('names', () => {
  test('different types with one title are named after their places', async () => {
    const properties = {home: address('street'), server: address('host')}
    const before = await typesOf({properties})
    expect(Object.keys(before).sort()).toEqual(['Config', 'HomeAddress', 'ServerAddress'])
    const after = await typesOf({properties: {proxy: address('port'), ...properties}})
    expect(after.HomeAddress).toEqual(before.HomeAddress)
    expect(after.ServerAddress).toEqual(before.ServerAddress)
  })

  test('the place says as much as it takes', async () => {
    const properties = {
      dev: {title: 'Dev', properties: {server: address('a')}},
      prod: {title: 'Prod', properties: {server: address('b'), address: address('c')}},
    }
    expect(await namesOf({properties})).toEqual([
      'Config',
      'Dev',
      'DevServerAddress',
      'Prod',
      'ProdAddress',
      'ProdServerAddress',
    ])
  })

  test('the same type with the same title is declared once (#510)', async () => {
    const properties = {
      p1: address('x'),
      p2: {...address('x'), description: 'The other end'},
      list: {type: 'array', items: address('x')},
    }
    const types = await typesOf({properties})
    expect(Object.keys(types).sort()).toEqual(['Address', 'Config'])
    expect(types.Config).toContain('   * The other end')
  })

  test('the same recursive type is declared once', async () => {
    const tree = {title: 'Tree', properties: {children: {type: 'array', items: {$ref: '#/definitions/tree'}}}}
    const other = {title: 'Tree', properties: {children: {type: 'array', items: {$ref: '#/definitions/other'}}}}
    const leaf = {title: 'Tree', properties: {children: {type: 'array', items: {type: 'string'}}}}
    const properties = {a: {$ref: '#/definitions/tree'}, b: {$ref: '#/definitions/other'}}
    expect(await namesOf({definitions: {tree, other}, properties})).toEqual(['Config', 'Tree'])
    expect(await namesOf({definitions: {tree, other: leaf}, properties})).toEqual(['Config', 'Other', 'Tree'])
  })

  test('a definition keeps its name whatever else asks for it', async () => {
    const definitions = {Address: object('street')}
    const home = {$ref: '#/definitions/Address'}
    const types = await typesOf({definitions, properties: {home}})
    const crowded = await typesOf({
      definitions,
      properties: {
        server: address('host'),
        // a `$ref` with more beside it is a type of its own
        work: {...home, additionalProperties: true},
        home,
      },
    })
    expect(crowded.Address).toEqual(types.Address)
    expect(Object.keys(crowded).sort()).toEqual(['Address', 'Config', 'ServerAddress', 'WorkAddress'])
  })

  test('definitions with one title are named after their keys', async () => {
    const definitions = {home: address('street'), web: address('url')}
    const properties = {a: {$ref: '#/definitions/web'}, b: {$ref: '#/definitions/home'}}
    expect(await namesOf({definitions, properties})).toEqual(['Config', 'Home', 'Web'])
  })

  test('only what no place tells apart is numbered', async () => {
    const definitions = {'foo-bar': object('a'), fooBar: object('b'), FooBar: object('c')}
    const properties = {
      a: {$ref: '#/definitions/foo-bar'},
      b: {$ref: '#/definitions/fooBar'},
      c: {$ref: '#/definitions/FooBar'},
      either: {anyOf: [address('a'), address('b')]},
    }
    const types = await typesOf({definitions, properties})
    expect(Object.keys(types).sort()).toEqual(['Address', 'Address1', 'Config', 'FooBar', 'FooBar1', 'FooBar2'])
    expect(types.FooBar.join()).toContain('c?: string')
  })

  test('the title of a type that is a word or two is a comment (#373)', async () => {
    const properties = {
      surname: {type: 'string', title: 'Family name', description: 'As in the passport'},
      firstName: {type: 'string', title: 'First name'}, // which the property says already
      nick: {title: 'Nickname', anyOf: [{type: 'string'}, {type: 'null'}]},
      tags: {title: 'Labels', type: 'array', items: {type: 'string', title: 'Label'}, minItems: 1},
      color: {title: 'Color', enum: ['red', 'blue']},
      point: {title: 'Point', items: [{type: 'number'}, {type: 'number'}], minItems: 2, additionalItems: false},
      id: {$ref: '#/definitions/id'},
    }
    const types = await typesOf({properties, definitions: {id: {type: 'string', title: 'Identifier'}}})
    expect(Object.keys(types).sort()).toEqual(['Color', 'Config', 'Identifier', 'Point'])
    for (const line of ['   * Family name', '   * As in the passport', '   * Nickname', '  nick?: string | null;']) {
      expect(types.Config).toContain(line)
    }
    expect(types.Config.join()).not.toContain('First name')
    // unless `customName` says so
    const customName: Options['customName'] = ({title}) => title && `My${title}`
    expect(await namesOf({properties: {surname: properties.surname}}, {customName})).toEqual(['Config', 'MyFamilyName'])
  })

  test('titles in any script are names (#279)', async () => {
    const properties = {a: {...object('x'), title: '住所'}, b: {...object('y'), title: '2024'}}
    expect(await namesOf({title: 'Настройки', properties})).toEqual(['Настройки', '住所'])
  })

  test('the root type keeps its name', async () => {
    expect(await namesOf({title: 'Address', properties: {a: address('x')}})).toEqual(['AAddress', 'Address'])
  })

  // Random schemas with few titles, so that many types ask for the same names
  describe('an edit leaves unrelated names alone', () => {
    const TITLES = ['Address', 'Item', 'Server']
    const KEYS = ['home', 'item', 'list', 'server', 'work']

    function random(seed: number): <T>(options: readonly T[]) => T {
      return options => {
        seed = (seed * 48271) % 2147483647
        return options[seed % options.length]
      }
    }

    type Pick = ReturnType<typeof random>
    type Schema = Record<string, any>

    function randomSchema(pick: Pick, depth: number): Schema {
      const kind = depth === 0 ? 'string' : pick(['object', 'object', 'object', 'array', 'anyOf', 'ref', 'variation'])
      switch (kind) {
        case 'object': {
          const properties = Object.fromEntries([1, 2, 3].map(() => [pick(KEYS), randomSchema(pick, depth - 1)]))
          return {type: 'object', ...pick([{}, {title: pick(TITLES)}, {title: pick(TITLES)}]), properties}
        }
        case 'array':
          return {type: 'array', items: randomSchema(pick, depth - 1)}
        case 'anyOf':
          return {anyOf: [randomSchema(pick, depth - 1), randomSchema(pick, depth - 1)]}
        case 'ref':
          return {$ref: `#/definitions/${pick(KEYS)}`}
        case 'variation':
          return {$ref: `#/definitions/${pick(KEYS)}`, required: [pick(KEYS)]}
        default:
          return {type: pick(['string', 'number', 'boolean'])}
      }
    }

    function randomRoot(seed: number): Schema {
      const pick = random(seed)
      const definitions = Object.fromEntries(
        KEYS.map(_ => [
          _,
          {
            type: 'object',
            ...pick([{}, {title: pick(TITLES)}]),
            properties: {a: randomSchema(pick, 2)},
          },
        ]),
      )
      return {type: 'object', definitions, properties: {x: randomSchema(pick, 3), y: randomSchema(pick, 3)}}
    }

    function eachObject(value: unknown, visit: (schema: Schema) => void): void {
      if (typeof value === 'object' && value !== null) {
        Object.values(value).forEach(_ => eachObject(_, visit))
        if ('properties' in value && typeof (value as Schema).type === 'string') {
          visit(value)
        }
      }
    }

    const SEEDS = Array.from({length: 150}, (_, i) => i + 1)

    test('putting properties and definitions in another order', async () => {
      for (const seed of SEEDS) {
        const schema = randomRoot(seed)
        const reversed = structuredClone(schema)
        const reverse = (map: object) => Object.fromEntries(Object.entries(map).reverse())
        eachObject(reversed, _ => (_.properties = reverse(_.properties)))
        reversed.definitions = reverse(reversed.definitions)
        expect(await typesOf(reversed)).toEqual(await typesOf(schema))
      }
    })

    test('adding a property first', async () => {
      for (const seed of SEEDS) {
        const schema = randomRoot(seed)
        const before = await typesOf(schema)
        const edited = {...schema, properties: {extra: object('a', {title: 'Extra'}), ...schema.properties}}
        const after = await typesOf(edited)
        expect(after.Extra).toBeDefined()
        delete after.Extra
        after.Config = after.Config.filter(_ => !_.includes('extra?: Extra'))
        expect(after).toEqual(before)
      }
    })

    test('adding a type with a title that others have', async () => {
      for (const seed of SEEDS) {
        const schema = randomRoot(seed)
        const before = await typesOf(schema)
        const edited = {...schema, properties: {extra: object('unlike', {title: 'Address'}), ...schema.properties}}
        const after = await typesOf(edited)
        // A name may go, so that code which imports it stops compiling. It never comes to mean another type
        for (const [name, lines] of Object.entries(before)) {
          if (name !== 'Config' && after[name]) {
            expect(after[name].filter(_ => _.includes('unlike'))).toEqual([])
            const shape = (_: string) => _.replace(/\b[A-Z]\w*/g, 'Name')
            expect(after[name].map(shape).sort()).toEqual(lines.map(shape).sort())
          }
        }
      }
    })
  })
})
