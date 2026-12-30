import {expect, test} from 'bun:test'
import {compile, Options} from '../src'
import {JSONSchema4} from 'json-schema'

const text = {type: 'string'} as const
const a = {properties: {a: {}}, required: ['a']}
const b = {properties: {b: {}}, required: ['b']}

/** A closed object is also closed in the members that have no name of their own */
function closed(...anyOf: JSONSchema4[]): JSONSchema4 {
  return {type: 'object', properties: {a: text, b: text}, additionalProperties: false, anyOf}
}

const typesOf = (schema: JSONSchema4, customName: Options['customName'], options: Partial<Options> = {}) =>
  compile(schema, 'Root', {bannerComment: '', customName, ...options})

test('`customName` always gets normalized schemas, and the options as `this`', async () => {
  const wrong: unknown[] = []
  await typesOf(closed({properties: {a: {}}}, {properties: {b: {}}}), function (this: unknown, schema) {
    if (schema.properties && !(Array.isArray(schema.required) && 'additionalProperties' in schema)) {
      wrong.push(schema)
    }
    if (!(this as Options).customName) {
      wrong.push(this)
    }
    return undefined
  })
  expect(wrong).toEqual([])
})

test('`customName` gets the same object each time', async () => {
  const names = new Map<unknown, string>()
  const types = await typesOf(closed(a, b), schema => {
    if (!schema.properties || schema.anyOf || schema.allOf) {
      return
    }
    names.set(schema, names.get(schema) ?? `Shape${names.size + 1}`)
    return names.get(schema)
  })
  expect(types).toContain('interface Shape1 {')
  expect(types).toContain('interface Shape2 {')
})

test('a member stays closed if `customName` gives it no name that a type can have', async () => {
  const types = await typesOf(closed({...a, description: '—'}, b), schema => schema.description)
  expect(types).not.toContain('[k: string]')
})

test('`customName` sees no defaults on a schema that never gets them', async () => {
  const types = await typesOf({...closed(), anyOf: undefined, allOf: [{anyOf: [a, b]}]} as JSONSchema4, schema =>
    'additionalProperties' in schema && !schema.properties ? 'Obj' : undefined,
  )
  expect(types).not.toContain('[k: string]')
})

test('a member that `customName` names after its `const` stays open, like one with a title', async () => {
  const one = {properties: {kind: {const: 'one'}}, required: ['kind']}
  const two = {properties: {kind: {const: 'two'}}, required: ['kind']}
  const schema = (...anyOf: object[]) => ({...closed(...anyOf), properties: {a: text, kind: text}}) as JSONSchema4
  const types = await typesOf(schema(one, two), _ => {
    const kind = _.properties?.kind
    return typeof kind === 'object' && kind.enum ? String(kind.enum[0]) : undefined
  })
  expect(types).toBe(await typesOf(schema({...one, title: 'one'}, {...two, title: 'two'}), undefined))
  expect(types).toContain('export interface One {\n  kind: "one";\n  [k: string]: unknown;\n}')
})

test('what is inside a member that `customName` names stays open too', async () => {
  const schema = closed({properties: {a: {}}, 'x-name': 'Outer', anyOf: [a, b]} as JSONSchema4)
  const types = await typesOf(schema, _ => _['x-name'])
  expect(types.match(/\[k: string\]: unknown/g)).toHaveLength(3)
})

test('`customName` is not asked about members that the normalizer dropped or replaced', async () => {
  const types = await typesOf(
    closed({type: ['object', 'null'], properties: {a: {}}}, {type: 'array', properties: {a: {}}}, b),
    _ => (_.properties && (_.required as string[]).length > 5 ? 'Long' : undefined),
  )
  expect(types).toContain('Root')
})

test('a type that is closed itself has closed members, whoever names it', async () => {
  const schema = (name: object) =>
    ({
      oneOf: [
        {...closed(a, b), ...name},
        {title: 'Other', type: 'object', properties: {c: text}, additionalProperties: false},
      ],
    }) as JSONSchema4
  const types = await typesOf(schema({'x-name': 'Outer'}), _ => _['x-name'])
  expect(types).toBe(await typesOf(schema({title: 'Outer'}), undefined))
  expect(types).not.toContain('[k: string]')
})

test('a member that `customName` names keeps its own type', async () => {
  const path = () => ({type: 'object', properties: {path: text}, required: ['path'], additionalProperties: false})
  const git = {type: 'object', properties: {git: text}, required: ['git'], additionalProperties: false}
  const schema = {type: 'object', properties: {x: {oneOf: [path(), git]}, y: path()}} as JSONSchema4
  const types = await typesOf(schema, _ => (_.properties?.path && _.required ? 'Path' : undefined))
  expect(types).toContain('export interface Path {\n  path: string;\n}')
  expect(types).toContain('y?: Path;')
})

test('`customName` is only asked about schemas that are in the document', async () => {
  const of = (key: string) => ({
    type: 'object',
    properties: {[key]: text},
    required: [key],
    additionalProperties: false,
  })
  const types = await typesOf({oneOf: [of('path'), of('git')]} as JSONSchema4, _ =>
    _.properties ? `Has${Object.keys(_.properties)}` : undefined,
  )
  expect(types.match(/export interface \w+/g)).toEqual(['export interface Haspath', 'export interface Hasgit'])
})

test('`customName` gets the members of a union as the document has them', async () => {
  const of = (title: string, key: string) => ({
    title,
    type: 'object',
    properties: {[key]: text},
    required: [key],
    additionalProperties: false,
  })
  const schema = {type: 'object', properties: {x: {oneOf: [of('Path', 'path'), of('Git', 'git')]}}} as JSONSchema4
  const types = await typesOf(schema, _ => _.oneOf?.map(_ => _.title!.toUpperCase()).join('Or'))
  expect(types).toContain('export type PATHOrGIT =')
})

test('`customName` gets the members of a union further down as the document has them', async () => {
  const of = (title: string, key: string) => ({
    title,
    type: 'object',
    properties: {[key]: text},
    required: [key],
    additionalProperties: false,
  })
  const union = {oneOf: [of('Path', 'path'), of('Git', 'git')]}
  const nameOf = (_: any) => _?.oneOf?.map((_: any) => _.title.toUpperCase()).join('Or')
  const list = {type: 'object', properties: {x: {type: 'array', items: union}}} as JSONSchema4
  expect(await typesOf(list, _ => nameOf(_.items))).toContain('export type PATHOrGIT =')
  const part = {...closed({path: text}, {git: text}), allOf: [{properties: {path: text}, ...union}]} as JSONSchema4
  expect(await typesOf(part, nameOf)).toContain('export type PATHOrGIT =')
})
