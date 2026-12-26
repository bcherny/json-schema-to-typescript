import {describe, expect, test} from 'bun:test'
import {format} from 'prettier'
import {compile, DEFAULT_OPTIONS, JSONSchema, Options} from '../src'
import {compileTestCase} from './compilePool'
import {getOptions, getTestCases, hasOnly} from './e2eCases'

const suite = hasOnly() ? describe.skip : describe

// Users format generated files along with their own code, and that shouldn't change them. Prettier also rejects
// what isn't TypeScript.
suite('the output is laid out like Prettier would', () => {
  const STYLES: Options['style'][] = [
    {printWidth: 40},
    {bracketSpacing: true, printWidth: 80, semi: false, singleQuote: true, trailingComma: 'all'},
    {printWidth: 60, quoteProps: 'consistent', tabWidth: 4, trailingComma: 'es5', useTabs: true},
  ]
  // (these take Prettier seconds, and are made of the same things as the others)
  const LARGE = ['realWorld.azureDeploymentTemplate.ts', 'realWorld.fhir.ts']

  function prettify(code: string, style: Options['style']): Promise<string> {
    return format(code, {parser: 'typescript', ...DEFAULT_OPTIONS.style, ...style})
  }

  for (const [name, testCase] of getTestCases()) {
    // The user's own types are printed as they are
    const hasCustomTypes = /^customType|"tsType"/.test(name + JSON.stringify(testCase.input))
    if (testCase.error || hasCustomTypes || LARGE.includes(name)) {
      continue
    }
    test(name, async () => {
      const output = await compileTestCase(name)
      expect(output).toBe(await prettify(output, testCase.options?.style ?? {}))
      if (name.startsWith('realWorld.')) {
        return
      }
      for (const style of STYLES) {
        const output = await compile(testCase.input, name, {...getOptions(testCase), style})
        expect(output).toBe(await prettify(output, style))
      }
    })
  }
})

suite('style', () => {
  const schema: JSONSchema = {
    type: 'object',
    properties: {a: {description: 'Two\nlines', type: 'string'}, 'b-c': {enum: ['x']}},
    additionalProperties: false,
  }

  test('a whole Prettier config can be used, and what does not apply to types has no effect', async () => {
    const config = {arrowParens: 'avoid', overrides: [], parser: 'json', plugins: ['no-such-plugin'], semi: false}
    expect(await compile(schema, 'A', {style: config as Options['style']})).toBe(
      await compile(schema, 'A', {style: {semi: false}}),
    )
  })

  test('endOfLine applies to the whole file, comments included', async () => {
    const bannerComment = '// one\r\n// two\n'
    const expected = await compile(schema, 'A', {bannerComment})
    expect(expected).not.toContain('\r')
    for (const [endOfLine, newline] of [
      ['auto', '\n'],
      ['cr', '\r'],
      ['crlf', '\r\n'],
    ] as const) {
      expect(await compile(schema, 'A', {bannerComment, style: {endOfLine}})).toBe(expected.replace(/\n/g, newline))
    }
  })

  test("the user's own types and comments are printed as they are", async () => {
    const text = "Map<string,  'a'|'b'>"
    const output = await compile(
      {type: 'object', properties: {a: {tsType: text}, b: {type: 'string', format: 'x'}}, additionalProperties: false},
      'A',
      {bannerComment: "import  {X} from 'x'", formatTypes: {x: 'X   // x'}},
    )
    expect(output).toBe(`import  {X} from 'x'\n\nexport interface A {\n  a?: ${text};\n  b?: X   // x\n}\n`)
  })
})
