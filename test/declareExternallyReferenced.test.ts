import {expect, test} from 'bun:test'
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'fs'
import {tmpdir} from 'os'
import {join, relative} from 'path'
import {pathToFileURL} from 'url'
import {compile, compileFiles, compileFromFile, Options} from '../src'

const cwd = 'test/resources/ExternallyReferenced'
const options = {bannerComment: '', declareExternallyReferenced: false}

function declaredIn(output: string): string[] {
  return [...output.matchAll(/^export (?:const enum|interface|type) (\w+)/gm)].map(_ => _[1]).sort()
}

test('leaves out the types of other files only, enums included', async () => {
  const output = await compileFromFile(`${cwd}/order.json`, options)
  // `GiftContact` is written in order.json: `Contact`, closed
  expect(declaredIn(output)).toEqual(['GiftContact', 'Item', 'Order'])
  expect(output).toContain('customer?: Customer')
  expect(output).toContain('previous?: Customer')
  expect(output).toContain('status?: Status')
})

test('a `$ref` to the file being compiled by its own name leads to its own types', async () => {
  const own = {
    title: 'Order',
    type: 'object',
    properties: {self: {$ref: 'order.json#/definitions/Item'}},
  } as const
  expect(declaredIn(await compile(own, `${cwd}/order.json`, {...options, cwd}))).toEqual(['Item', 'Order'])
  expect(declaredIn(await compile(own, 'order', {...options, cwd}))).toEqual(['Item', 'Order'])
  expect(declaredIn(await compile(own, 'other', {...options, cwd}))).toEqual(['Order'])
})

test('does not declare the unused definitions of another file', async () => {
  const output = await compile({$ref: 'customer.json'}, 'root', {...options, cwd, unreachableDefinitions: true})
  expect(declaredIn(output)).toEqual(['Customer'])
})

test('compileFiles still imports what another file of the set declares', async () => {
  const files = ['order', 'customer'].map(_ => ({filename: `${_}.json`, outputPath: `${_}.d.ts`}))
  const [order, customer] = await compileFiles(files, {...options, cwd})
  expect(order).toContain('import type {Customer, Status} from "./customer.js"')
  expect(declaredIn(customer)).toEqual(['Contact', 'Customer', 'Status'])
})

/** `properties` compiled in a folder with `files`, and what the output declares besides the root */
async function declaredWith(
  files: Record<string, unknown>,
  schema: object,
  more: Partial<Options> = {},
  root: object = {title: 'Root', type: 'object', additionalProperties: false},
) {
  const dir = mkdtempSync(join(tmpdir(), 'json2ts-'))
  try {
    for (const [name, content] of Object.entries(files)) {
      writeFileSync(join(dir, name), JSON.stringify(content))
    }
    const output = await compile({...root, ...schema}, 'root', {
      ...options,
      cwd: dir,
      ...more,
    })
    return declaredIn(output).filter(_ => _ !== 'Root')
  } finally {
    rmSync(dir, {recursive: true})
  }
}

const person = {title: 'Person', type: 'object', properties: {name: {type: 'string'}}}

test('leaves out a type of another file however the `$ref` to it is written', async () => {
  const files = {
    'person.json': person,
    'alias.json': {$schema: 'http://json-schema.org/draft-07/schema#', $ref: 'person.json'},
  }
  for (const a of [
    {$ref: 'person.json'},
    {type: 'object', $ref: 'person.json'},
    {$ref: 'alias.json'},
    {$ref: 'person.json', nullable: true, description: 'Someone'},
  ]) {
    expect(await declaredWith(files, {properties: {a}})).toEqual([])
  }
})

test('leaves out a type of another file that a compiler phase replaces', async () => {
  const files = {
    'types.json': {
      definitions: {
        // the optimizer makes it `unknown`; the normalizer gives each member the `type`, and moves the enum into `anyOf`
        Meta: {title: 'Metadata', anyOf: [{type: 'string'}, {}]},
        ContactPoint: {
          type: 'string',
          oneOf: [
            {title: 'Email', format: 'email'},
            {title: 'Phone', pattern: '^[+]'},
          ],
        },
        Size: {title: 'Size', type: 'string', enum: ['s'], nullable: true},
      },
    },
  }
  const properties = {
    Metadata: {$ref: 'types.json#/definitions/Meta'},
    b: {$ref: 'types.json#/definitions/ContactPoint'},
    c: {$ref: 'types.json#/definitions/Size'},
  }
  expect(await declaredWith(files, {properties}, {inferStringEnumKeysFromValues: true})).toEqual([])
})

test('declares a type of another file under a name that only this file gives it', async () => {
  const files = {
    'types.json': {definitions: {Color: {enum: ['red'], tsEnumNames: ['Red']}, Code: {type: 'string'}}},
  }
  const color = {$ref: 'types.json#/definitions/Color'}
  expect(await declaredWith(files, {properties: {bg: color}})).toEqual(['Bg'])
  expect(await declaredWith(files, {properties: {color}})).toEqual([])
  const Currency = {$ref: 'types.json#/definitions/Code'}
  const properties = {currency: {$ref: '#/definitions/Currency'}}
  expect(await declaredWith(files, {properties, definitions: {Currency}})).toEqual(['Currency'])
  // an object is named after the `$ref` that led to it, which is this file's
  const Buyer = {$ref: 'untitled.json'}
  const untitled = {type: 'object', properties: {name: {type: 'string'}}}
  const buyer = {$ref: '#/definitions/Buyer'}
  expect(await declaredWith({'untitled.json': untitled}, {definitions: {Buyer}, properties: {buyer}})).toEqual([
    'Buyer',
  ])
  // printed inline there
  const address = {$ref: 'ext.json#/properties/address'}
  expect(await declaredWith({'ext.json': {properties: {address: untitled}}}, {properties: {address}})).toEqual([
    'Address',
  ])
  // so is an `enum` that is no TypeScript enum
  const Status = {$ref: 'ext.json#/properties/status'}
  const ext = {properties: {status: {enum: ['open', 'closed']}}}
  const status = {$ref: '#/definitions/Status'}
  expect(await declaredWith({'ext.json': ext}, {definitions: {Status}, properties: {status}})).toEqual(['Status'])
  // that the two files give to different types
  const twoPeople = {'a.json': person, 'b.json': {...person, required: ['name']}}
  const people = {a: {$ref: 'a.json'}, b: {$ref: 'b.json'}}
  expect(await declaredWith(twoPeople, {properties: people})).toEqual(['APerson', 'BPerson'])
  // the same name in both files
  const code = {$ref: '#/definitions/Code'}
  expect(await declaredWith(files, {properties: {code}, definitions: {Code: Currency}})).toEqual([])
})

test('tells files with the same name and another extension apart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'json2ts-'))
  try {
    writeFileSync(join(dir, 'order.json'), JSON.stringify({title: 'Order', properties: {by: {$ref: 'order.yaml'}}}))
    writeFileSync(join(dir, 'order.yaml'), JSON.stringify(person))
    expect(declaredIn(await compileFromFile(join(dir, 'order.json'), options))).toEqual(['Order'])
  } finally {
    rmSync(dir, {recursive: true})
  }
})

test('declares what this file makes of a type of another file', async () => {
  const files = {'person.json': person}
  const type = ['object', 'null']
  expect(await declaredWith(files, {properties: {owner: {$ref: 'person.json', type}}})).toEqual(['Person'])
  const additionalProperties = {title: 'Extra', enum: ['a', 'b']}
  const dictionary = {title: 'Dictionary', type: 'object', additionalProperties: {type: 'string'}}
  const properties = {a: {$ref: 'dictionary.json', additionalProperties}}
  // `type` beside a `$ref` to what is a `$ref` itself
  const alias = {'person.json': person, 'alias.json': {title: 'Alias', $ref: 'person.json'}}
  expect(await declaredWith(alias, {properties: {a: {$ref: 'alias.json'}}})).toEqual([])
  expect(await declaredWith(alias, {properties: {a: {$ref: 'alias.json', type}}})).toEqual(['Alias'])
  expect(await declaredWith({'dictionary.json': dictionary}, {properties})).toEqual(['Dictionary', 'Extra'])
})

test('works without a name', async () => {
  // @ts-expect-error for JavaScript callers
  expect(declaredIn(await compile({title: 'X', type: 'string'}, undefined, options))).toEqual(['X'])
})

test('asks `customName` what the other file calls a type', async () => {
  const files = {'types.json': {definitions: {person_def: person, Color: {enum: ['r'], tsEnumNames: ['R']}}}}
  const a = {$ref: 'types.json#/definitions/person_def'}
  const customName: Options['customName'] = (schema, key) => 'I' + (schema.title ?? key ?? '')
  expect(await declaredWith(files, {properties: {a}}, {customName})).toEqual(['IRoot'])
  const bg = {$ref: 'types.json#/definitions/Color'}
  expect(await declaredWith(files, {properties: {bg}}, {customName})).toEqual(['IRoot', 'Ibg'])
})

test('recognizes itself by the URL in its `$id`, and in a folder with `#` in its name', async () => {
  const url = 'https://example.com/order.json'
  for (const id of ['id', '$id']) {
    const definitions = {Item: {type: 'object', properties: {sku: {type: 'string'}}}} as const
    const schema = {[id]: url, title: 'Root', properties: {item: {$ref: `${url}#/definitions/Item`}}, definitions}
    const http = {order: 1, canRead: true, read: () => JSON.stringify(schema)}
    const output = await compile(schema, 'other', {...options, $refOptions: {resolve: {http}}})
    expect(declaredIn(output)).toEqual(['Item', 'Root'])
  }
  const dir = mkdtempSync(join(tmpdir(), 'json2ts#'))
  try {
    writeFileSync(
      join(dir, 'order.json'),
      JSON.stringify({title: 'Order', $defs: {X: person}, items: {$ref: 'order.json#/$defs/X'}}),
    )
    expect(declaredIn(await compileFromFile(join(dir, 'order.json'), options))).toEqual(['Order', 'Person'])
  } finally {
    rmSync(dir, {recursive: true})
  }
})

const colors = (value: string) => ({title: 'Color', enum: [value], tsEnumNames: [value.toUpperCase()]})

test('declares a type that the other file has under another name', async () => {
  // the two are `AColor` and `BColor` there
  const two = {'ext.json': {properties: {a: colors('r'), b: colors('g')}}}
  expect(await declaredWith(two, {properties: {a: {$ref: 'ext.json#/properties/a'}}})).toEqual(['Color'])
  expect(await declaredWith(two, {properties: {b: {$ref: 'ext.json#/properties/b'}}})).toEqual(['Color'])
  // both files call `Buyer` `Person`, which is what it leads to
  const {title: _, ...untitled} = person
  const alias = {
    'customer.json': {
      type: 'object',
      properties: {buyer: {$ref: '#/definitions/Buyer'}},
      definitions: {Buyer: {$ref: '#/definitions/Person'}, Person: untitled},
    },
  }
  const definition = (name: string) => ({properties: {x: {$ref: `customer.json#/definitions/${name}`}}})
  expect(await declaredWith(alias, definition('Buyer'))).toEqual([])
  expect(await declaredWith(alias, definition('Person'))).toEqual([])
  // both files name it after the escaped `$ref`
  const x = {$ref: '#/definitions/Postal%20Address'}
  const escaped = {'types.json': {properties: {x}, definitions: {'Postal Address': untitled}}}
  expect(await declaredWith(escaped, {properties: {x: {$ref: `types.json${x.$ref}`}}})).toEqual([])
})

test('declares a type of another file that compiling that file never declares', async () => {
  const openapi = {'openapi.json': {components: {schemas: {Color: colors('r')}}}}
  const color = {$ref: 'openapi.json#/components/schemas/Color'}
  expect(await declaredWith(openapi, {properties: {color}})).toEqual(['Color'])
  // a list is no schema
  const mixins = {'mixins.json': [{title: 'Named', type: 'object', properties: {color: colors('r')}}]}
  expect(await declaredWith(mixins, {allOf: {$ref: 'mixins.json'}})).toEqual(['Color', 'Named'])
})

test('declares the definitions beside a `$ref` to another file', async () => {
  const address = (name: string) => ({Address: {type: 'object', properties: {[name]: {type: 'string'}}}})
  const base = {'base.json': {title: 'Base', type: 'object', definitions: address('street')}}
  const schema = {$ref: 'base.json', definitions: address('zip')}
  expect(await declaredWith(base, schema, {unreachableDefinitions: true}, {})).toEqual(['Address', 'Base'])
})

test('tells the file being compiled from one with the same `$id`', async () => {
  const $id = 'http://example.com/example.json'
  const files = {'person.json': {$id, ...person}}
  expect(await declaredWith(files, {$id, properties: {a: {$ref: 'person.json'}}})).toEqual([])
})

test('recognizes itself by a name with a dot in it', async () => {
  const definitions = {Item: {type: 'object', properties: {sku: {type: 'string'}}}} as const
  const files = {'order.schema.json': {definitions}}
  const dir = mkdtempSync(join(tmpdir(), 'json2ts-'))
  try {
    writeFileSync(join(dir, 'order.schema.json'), JSON.stringify(files['order.schema.json']))
    const schema = {title: 'Order', properties: {item: {$ref: 'order.schema.json#/definitions/Item'}}, definitions}
    expect(declaredIn(await compile(schema, 'order.schema', {...options, cwd: dir}))).toEqual(['Item', 'Order'])
  } finally {
    rmSync(dir, {recursive: true})
  }
})

test('leaves the objects of a `resolve` plugin without a trace', async () => {
  const customer = {title: 'Customer', type: 'object', properties: {name: {type: 'string'}}, definitions: {S: person}}
  const file = {order: 1, canRead: true, read: () => customer as unknown as string}
  const read = (definition: string) => {
    const schema = {title: 'Order', properties: {a: {$ref: `customer.json#/definitions/${definition}`}}}
    return compile(schema, 'order', {...options, $refOptions: {resolve: {file}}})
  }
  expect(declaredIn(await read('S'))).toEqual(['Order'])
  await expect(read('Missing')).rejects.toThrow()
  expect(JSON.stringify(customer)).not.toContain('json-schema-to-typescript')
})

test('takes what `resolve` and `parse` plugins return', async () => {
  const link = (title: string, $ref: string) => ({title, type: 'object', properties: {a: {$ref}}})
  const documents: Record<string, unknown> = {
    'x.json': {...link('X', 'z.json'), allOf: {$ref: 'list.json'}},
    'y.json': link('Y', 'z.json'),
    'z.json': person,
    'list.json': [{title: 'Listed', type: 'object', properties: {b: {type: 'string'}}}],
  }
  const schema = {title: 'Root', properties: {x: {$ref: 'x.json'}, y: {$ref: 'y.json'}, z: {$ref: 'z.json'}}} as const
  // the same objects each time, which are not to be changed for the next one
  for (const order of [1, undefined]) {
    const read = ({url}: {url: string}) => structuredClone(documents)[url.split('/').pop()!] as string
    const objects = new Map<string, unknown>()
    const mine = {
      order,
      canRead: true,
      read: (file: {url: string}) =>
        (objects.get(file.url) ?? objects.set(file.url, read(file)).get(file.url)) as string,
    }
    const $refOptions = {resolve: {file: false, mine}} as Options['$refOptions']
    expect(declaredIn(await compile(schema, 'root', {...options, $refOptions}))).toEqual(['Root'])
  }
  const parse = (file: {data: unknown}, callback: (error: null, data: unknown) => void) => {
    callback(null, JSON.parse(String(file.data)))
  }
  const $refOptions = {parse: {mine: {order: 1, canParse: true, parse}}} as unknown as Options['$refOptions']
  expect(await declaredWith({'person.json': person}, {properties: {a: {$ref: 'person.json'}}}, {$refOptions})).toEqual(
    [],
  )
})

test('takes inherited options', async () => {
  const inherited = Object.create({...options, cwd})
  const output = await compile({title: 'Root', properties: {a: {$ref: 'customer.json'}}}, 'root', inherited)
  expect(declaredIn(output)).toEqual(['Root'])
})

test('leaves out a type of another file that has a malformed definition', async () => {
  const properties = {owner: {$ref: '#/definitions/Person'}}
  const files = {'types.json': {properties, definitions: {Person: person, Unused: {description: 12}}}}
  const a = {$ref: 'types.json#/definitions/Person'}
  for (const unreachableDefinitions of [false, true]) {
    expect(await declaredWith(files, {properties: {a}}, {unreachableDefinitions})).toEqual([])
  }
})

test('leaves out a type of a file that is referred to in two ways, or has an odd name', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'json2ts-'))
  try {
    writeFileSync(join(dir, 'person.json'), JSON.stringify(person))
    writeFileSync(join(dir, 'a%20b.json'), JSON.stringify({...person, title: 'Odd'}))
    const url = `${pathToFileURL(dir)}/person.json`
    const properties = {a: {$ref: 'person.json'}, b: {$ref: url}, c: {$ref: 'a%2520b.json'}}
    const output = await compile({title: 'Root', properties}, 'root', {...options, cwd: dir})
    expect(declaredIn(output).filter(_ => _ !== 'Person1')).toEqual(['Root'])
  } finally {
    rmSync(dir, {recursive: true})
  }
})

test('leaves out a type of another file in the definitions beside a `$ref`', async () => {
  const files = {'base.json': {title: 'Base', type: 'object'}, 'person.json': person}
  const schema = {$ref: 'base.json', definitions: {Owner: {type: 'object', $ref: 'person.json'}}}
  expect(await declaredWith(files, schema, {unreachableDefinitions: true}, {})).toEqual(['Base'])
})

test('recognizes itself by its contents, and by a relative `$id`', async () => {
  const item = {type: 'object', properties: {sku: {type: 'string'}}} as const
  const refers = {properties: {item: {$ref: 'order.json#/definitions/Item'}}, definitions: {Item: item}}
  const dir = mkdtempSync(join(tmpdir(), 'json2ts-'))
  try {
    for (const $id of [
      'https://example.com/order.json',
      'https://example.com/order',
      'urn:example:order',
      'Order',
      'order.json',
    ]) {
      const schema = {$id, title: 'Order', ...refers}
      const description = $id === 'order.json' ? 'Changed since' : undefined
      writeFileSync(join(dir, 'order.json'), JSON.stringify({...schema, description}))
      for (const changed of [{}, {description: 'Changed here'}]) {
        const output = await compile({...schema, ...changed}, 'other', {...options, cwd: relative(process.cwd(), dir)})
        expect(declaredIn(output)).toEqual(['Item', 'Order'])
      }
    }
  } finally {
    rmSync(dir, {recursive: true})
  }
})

test('sees that another file has changed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'json2ts-'))
  try {
    const schema = {title: 'Root', properties: {a: {$ref: 'types.json#/properties/a'}}}
    for (const b of [undefined, {...colors('g')}]) {
      const properties = {...(b && {b}), a: colors('r')} // (`a` is `Color1` if it comes after another one)
      writeFileSync(join(dir, 'types.json'), JSON.stringify({properties}))
      const output = await compile(schema, 'root', {...options, cwd: dir})
      expect(declaredIn(output)).toEqual(b ? ['Color', 'Root'] : ['Root'])
    }
  } finally {
    rmSync(dir, {recursive: true})
  }
})

test('declares a type that its own file only has through a third file', async () => {
  const thing = {$ref: 'b.json#/components/Thing'}
  const files = {
    'b.json': {title: 'B', properties: {c: {$ref: 'c.json'}}, components: {Thing: {...person, title: 'Thing'}}},
    'c.json': {title: 'C', properties: {thing}},
  }
  expect(await declaredWith(files, {properties: {thing}})).toEqual(['Thing'])
})

test('compiles only the files whose types it reaches', async () => {
  const read: string[] = []
  const next = (file: string) => ({title: file.toUpperCase(), type: 'object', properties: {next: {$ref: file}}})
  const files = {'a.json': next('b.json'), 'b.json': next('c.json'), 'c.json': person}
  const customName = (schema: {title?: string}) => {
    read.push(schema.title ?? '')
    return undefined
  }
  await declaredWith(files, {properties: {a: {$ref: 'a.json'}}}, {customName})
  const all = read.length
  expect(all).toBeGreaterThan(0)
  expect(read.filter(_ => _ === 'Person').length).toBe(2)
})

test('a function that returns something else in the next compile is asked again', async () => {
  const files = {'person.json': {...person, title: 'Person'}}
  let prefix = ''
  const customName = ({title}: {title?: string}) => title && prefix + title
  for (prefix of ['A', 'B']) {
    expect(await declaredWith(files, {properties: {a: {$ref: 'person.json'}}}, {customName})).toEqual([prefix + 'Root'])
  }
})

test('leaves out a type that its own file declares for a copy of it', async () => {
  const X = {type: 'object', properties: {n: {type: 'string'}}}
  const $ref = '#/definitions/X'
  const files = {
    'typed.json': {title: 'E', properties: {a: {type: 'object', $ref}}, definitions: {X}},
    'copy.json': {$ref, definitions: {X: {title: 'X', ...X}}},
    'titled.json': {title: 'X', $id: 'http://example.com/x', $ref, definitions: {X}},
    'long.json': {$ref, maxProperties: 9, 'x-by': 'me', definitions: {X: {title: 'X', ...X}}},
    'chain.json': {$ref, definitions: {X: {type: 'object', $ref: '#/definitions/Y'}, Y: {title: 'X', ...X}}},
    'own.json': {$ref, definitions: {X: {title: 'X', $ref: '#/definitions/Y', properties: {m: {}}}, Y: X}},
  }
  for (const file of Object.keys(files)) {
    expect([file, await declaredWith(files, {properties: {x: {$ref: file + $ref}}})]).toEqual([file, []])
  }
})

test('declares a type made of a type of another file, or that has another type there', async () => {
  const definitions = {X: {...person, title: 'X'}, Owner: {type: ['object', 'null'], $ref: 'person.json'}}
  const files = {
    'person.json': person,
    'types.json': {title: 'Types', definitions},
    'nullable.json': {type: ['object', 'null'], $ref: '#/definitions/X', definitions},
  }
  const tags = {title: 'Tags', type: 'array', items: {type: 'string'}}
  const readOnly = {type: 'array', readOnly: true, $ref: '#/definitions/Tags'}
  Object.assign(files, {'tags.json': {title: 'T', properties: {a: readOnly}, definitions: {Tags: tags}}})
  const t = {$ref: 'tags.json#/definitions/Tags'}
  expect(await declaredWith(files, {properties: {t}}, {readonlyKeyword: true})).toEqual(['Tags'])
  const a = {$ref: 'types.json#/definitions/Owner', additionalProperties: false}
  expect(await declaredWith(files, {properties: {a}})).toEqual(['Person'])
  expect(await declaredWith(files, {properties: {x: {$ref: 'nullable.json#/definitions/X'}}})).toEqual(['X'])
})

test('declares a type that this file has too', async () => {
  const files = {'person.json': person}
  const theirs = {$ref: 'person.json'}
  expect(await declaredWith(files, {properties: {theirs}})).toEqual([])
  expect(await declaredWith(files, {properties: {theirs, own: person}})).toEqual(['Person'])
})

test('every type it leaves out has the same name in the file it is from, if two files have the same enum', async () => {
  const status = {enum: ['a', 'b'], tsEnumNames: ['A', 'B']}
  const Item = {title: 'Item', type: 'object', properties: {status}}
  const Order = {title: 'Order', type: 'object', properties: {status, item: {$ref: 'common.json#/definitions/Item'}}}
  const files = {
    'common.json': {definitions: {Item}},
    'order.json': {properties: {o: {$ref: '#/definitions/Order'}}, definitions: {Order}},
  }
  const own = {title: 'Status', type: 'object', properties: {n: {type: 'number'}}}
  const main = {properties: {o: {$ref: 'order.json#/definitions/Order', required: ['status']}, own}}
  // (order.json calls the enum `Status`, so what it is called here has to be declared)
  expect(await declaredWith(files, main)).toEqual(['Order', 'OrderStatus', 'Status'])
})

test('leaves out the type of a URL with a query', async () => {
  const user = {type: 'object', properties: {n: {type: 'string'}}}
  const http = {order: 1, canRead: true, read: () => JSON.stringify(user)}
  const schema = {type: 'object', properties: {a: {$ref: 'https://example.com/user.json?v=1.2'}}} as const
  const output = await compile(schema, 'main', {...options, $refOptions: {resolve: {http}}})
  expect(output).toContain('a?: User;')
  expect(declaredIn(output)).toEqual(['Main'])
})

test('leaves out a type made of two parts, which only has one name', async () => {
  const properties = {note: {type: 'string'}}
  const contact = {type: 'object', properties, anyOf: [{required: ['email']}, {required: ['phone']}]}
  const files = {'types.json': {title: 'T', properties: {c: {$ref: '#/definitions/contact'}}, definitions: {contact}}}
  const own = {title: 'Contact', type: 'object', properties: {id: {type: 'number'}}}
  const theirs = {$ref: 'types.json#/definitions/contact'}
  const declared = await declaredWith(files, {properties: {own, theirs}})
  expect(declared).toEqual(['OwnContact'])
})

test('leaves out a type that the root of another file is, where a `$ref` beside it gets moved', async () => {
  const Owner = {title: 'Owner', type: 'object', properties: {n: {type: 'string'}}}
  const $ref = '#/definitions/Dog/properties/owner'
  const definitions = {Animal: person, Dog: {$ref: '#/definitions/Animal', properties: {owner: Owner}}}
  const files = {'types.json': {$ref, definitions}}
  expect(await declaredWith(files, {properties: {o: {$ref: 'types.json' + $ref}}})).toEqual([])
})

test('leaves out a type that another file makes of one from a third file', async () => {
  const declaredFor = (Home: object) => {
    const files = {
      'address.json': {type: 'object', properties: {city: {type: 'string'}}},
      'person.json': {title: 'Person', properties: {home: {$ref: '#/definitions/Home'}}, definitions: {Home}},
    }
    return declaredWith(files, {properties: {home: {$ref: 'person.json#/definitions/Home'}}})
  }
  expect(await declaredFor({$ref: 'address.json', properties: {zip: {type: 'string'}}})).toEqual([])
  // (this is `Address`, which the third file declares)
  expect(await declaredFor({$ref: 'address.json'})).toEqual([])
  expect(await declaredFor({type: 'object', $ref: 'address.json'})).toEqual([])
})

test('a file whose path is known is not another one with its `$id`', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'json2ts-'))
  try {
    const v1 = {
      $id: 'Order',
      properties: {item: {$ref: '#/definitions/Item'}},
      definitions: {Item: {...person, title: 'Item'}},
    }
    const v2 = {$id: 'Order', properties: {old: {$ref: '../v1/order.json#/definitions/Item'}}}
    for (const [name, schema] of Object.entries({v1, v2})) {
      mkdirSync(join(dir, name))
      writeFileSync(join(dir, name, 'order.json'), JSON.stringify(schema))
    }
    expect(declaredIn(await compileFromFile(join(dir, 'v2/order.json'), options))).toEqual(['Order'])
  } finally {
    rmSync(dir, {recursive: true})
  }
})

test('knows which of two definitions called the same another file declares, with `definitions` and `$defs`', async () => {
  const number = {type: 'object', properties: {n: {type: 'number'}}}
  const text = {type: 'object', properties: {s: {type: 'string'}}}
  const properties = {x: {$ref: '#/definitions/a'}, y: {$ref: '#/$defs/a'}}
  const files = {'b.json': {title: 'B', properties, definitions: {a: number}, $defs: {a: text}}}
  const b = {$ref: 'b.json'}
  expect(await declaredWith(files, {properties: {b}})).toEqual([])
  expect(await declaredWith(files, {properties: {b, c: {$ref: 'b.json#/$defs/a'}}})).toEqual([])
})

test('leaves out a type that is a union in the file it is from, and not where it is used', async () => {
  const part = (name: string) => ({type: 'object', properties: {[name]: {type: 'string'}}, required: [name]})
  const kind = {enum: ['a', 'b']}
  const condition = {if: {properties: {kind: {const: 'a'}}}, then: {properties: {x: {type: 'string'}}}}
  const files = {'b.json': {title: 'B', type: 'object', properties: {kind}, ...condition}}
  const b = {$ref: 'b.json'}
  expect(await declaredWith(files, {properties: {b, both: {allOf: [b, part('z')]}}})).toEqual([])
})
