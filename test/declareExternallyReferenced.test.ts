import {expect, test} from 'bun:test'
import {compile, compileFiles, compileFromFile} from '../src'

const cwd = 'test/resources/ExternallyReferenced'
const options = {bannerComment: '', declareExternallyReferenced: false}

function declaredIn(output: string): string[] {
  return [...output.matchAll(/^export (?:const enum|interface|type) (\w+)/gm)].map(_ => _[1]).sort()
}

test('leaves out the types of other files only, enums included', async () => {
  const output = await compileFromFile(`${cwd}/order.json`, options)
  // `Contact1` is written in order.json: `Contact`, closed
  expect(declaredIn(output)).toEqual(['Contact1', 'Item', 'Order', 'OrderId'])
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
