import {expect, test} from 'bun:test'
import {compile} from '../src'

/** A slow regex (this one takes hours) only gets to run on a property if the output depends on whether it matches */
test("doesn't match typed properties against `patternProperties`", async () => {
  const name = `${'a'.repeat(60)}!`
  const output = await compile(
    {
      type: 'object',
      properties: {[name]: {type: 'string'}},
      patternProperties: {'^(a+)+$': {type: 'string'}},
    },
    'SlowPattern',
  )
  expect(output).toContain(`"${name}"?: string`)
})
