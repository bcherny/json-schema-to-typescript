import {expect, test} from 'bun:test'
import {mkdtempSync, rmSync, writeFileSync} from 'fs'
import {tmpdir} from 'os'
import {join} from 'path'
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
async function declaredWith(files: Record<string, unknown>, schema: object, more: Partial<Options> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'json2ts-'))
  try {
    for (const [name, content] of Object.entries(files)) {
      writeFileSync(join(dir, name), JSON.stringify(content))
    }
    const output = await compile({title: 'Root', type: 'object', additionalProperties: false, ...schema}, 'root', {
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
    const $refOptions = {dereference: {cloneReferences: true}}
    expect(await declaredWith(files, {properties: {a}}, {$refOptions})).toEqual([])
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
