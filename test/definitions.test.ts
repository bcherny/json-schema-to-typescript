import {expect, test} from 'bun:test'
import {compile} from '../src'

/** `count` definitions that all refer to all of them */
function tangle(count: number) {
  const names = Array.from({length: count}, (_, i) => `D${i}`)
  const properties = () => Object.fromEntries(names.map(_ => [_, {$ref: `#/definitions/${_}`}]))
  return Object.fromEntries(names.map(_ => [_, {type: 'object' as const, properties: properties()}]))
}

test('merges `definitions` and `$defs` that refer to each other a lot without comparing along every path', async () => {
  const schema = {$ref: '#/$defs/D0', definitions: tangle(30), $defs: {...tangle(30), Other: {type: 'string' as const}}}
  const output = await compile(schema as any, 'Root', {format: false, unreachableDefinitions: true})
  expect(output.match(/^export interface \w+/gm)?.length).toBeLessThan(33)
}, 10_000)
