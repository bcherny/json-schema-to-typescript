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
