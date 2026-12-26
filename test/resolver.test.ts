import {describe, expect, test} from 'bun:test'
import {markSharedNodes} from '../src/resolver'
import {JSONSchema, Shared} from '../src/types/JSONSchema'
import {hasOnly} from './e2eCases'

const suite = hasOnly() ? describe.skip : describe

suite('resolver', () => {
  test('a node held in two places is marked shared; one held twice by the same object is not', () => {
    const shared: JSONSchema = {type: 'string'}
    const schema = markSharedNodes({properties: {a: shared, b: shared}, anyOf: [shared]}) as any
    expect(schema.properties.a[Shared]).toBe(true)
    expect(schema.properties[Shared]).toBe(undefined)
    expect(schema.anyOf[Shared]).toBe(undefined)
    expect((markSharedNodes({properties: {a: shared, b: shared}}) as any).properties[Shared]).toBe(undefined)
    const twice: JSONSchema = {type: 'number'}
    expect((markSharedNodes({properties: {a: twice, b: twice}}) as any).properties.a[Shared]).toBe(undefined)
  })
})
