import {describe, expect, test} from 'bun:test'
import {join} from 'path'
import {compile, Options} from '../src'
import {validateOptions} from '../src/optionValidator'
import {hasOnly} from './e2eCases'

const suite = hasOnly() ? describe.skip : describe

suite('default options', () => {
  test('an option that is undefined counts as not given', async () => {
    const schema = {type: 'object', properties: {a: {type: 'string', const: 'x'}}} as const
    const options = {
      bannerComment: undefined,
      cwd: undefined,
      maxItems: undefined,
      style: {semi: undefined, singleQuote: true},
    } as unknown as Partial<Options>
    expect(await compile(schema, 'A', options)).toBe(await compile(schema, 'A', {style: {singleQuote: true}}))
    expect(await compile(schema, 'A', {style: undefined})).toBe(await compile(schema, 'A'))
  })

  test('an option that the object inherits counts as given', async () => {
    const options = {additionalProperties: false, style: {semi: false}}
    expect(await compile({type: 'object'}, 'A', Object.create(options))).toBe(
      await compile({type: 'object'}, 'A', options),
    )
  })

  test('$refOptions can be inherited', async () => {
    const read = () => '{"title": "Person", "type": "object"}'
    const $refOptions = Object.create({resolve: {db: {order: 1, canRead: /^db:/, read}}})
    const output = await compile({properties: {a: {$ref: 'db://person'}}}, 'A', {$refOptions})
    expect(output).toContain('a?: Person')
  })

  test('changing an option while a schema compiles does not affect it', async () => {
    const formatTypes: Record<string, string> = {}
    const output = compile({type: 'object', properties: {a: {type: 'string', format: 'date'}}}, 'A', {formatTypes})
    formatTypes.date = 'Date'
    expect(await output).toContain('a?: string')

    const schema = {properties: {a: {$ref: 'Schema.yaml'}, b: {const: {$ref: 'Schema.yaml'}}}} as any
    for (const declareExternallyReferenced of [true, false]) {
      const $refOptions: any = {dereference: {}}
      const options = {cwd: join(__dirname, 'resources'), declareExternallyReferenced, $refOptions}
      const expected = await compile(schema, 'A', options)
      const actual = compile(schema, 'A', options)
      $refOptions.dereference.externalReferenceResolution = 'root'
      expect(await actual).toBe(expected)
    }
  })
})

suite('validateOptions', () => {
  test('cwd has to be a string', async () => {
    for (const cwd of [null, ['a', 'b']]) {
      expect(() => validateOptions({cwd: cwd as unknown as string})).toThrow('Expected options.cwd')
      await expect(compile({}, 'A', {cwd: cwd as unknown as string})).rejects.toThrow('Expected options.cwd')
    }
  })

  test('maxItems accepts -1 and any larger number', () => {
    for (const maxItems of [-1, 0, 1, 20, Infinity]) {
      expect(() => validateOptions({maxItems})).not.toThrow()
    }
  })

  // The CLI hands over `true` for a bare `--maxItems`, a string for `--maxItems abc` and an
  // array for a repeated flag; all used to be compared with `>` as if they were numbers.
  test('maxItems rejects a non-number, NaN and a number below -1', () => {
    const cases: [unknown, string][] = [
      [true, 'true'],
      ['-1', '"-1"'],
      ['abc', '"abc"'],
      [[-1, -1], '[-1,-1]'],
      [NaN, 'null'],
    ]
    for (const [maxItems, given] of cases) {
      expect(() => validateOptions({maxItems: maxItems as number})).toThrow(
        TypeError(`Expected options.maxItems to be a number >= -1, but was given ${given}.`),
      )
    }
    expect(() => validateOptions({maxItems: -2})).toThrow(
      RangeError('Expected options.maxItems to be a number >= -1, but was given -2.'),
    )
  })

  test('$refOptions', () => {
    const validate = ($refOptions: object) => () => validateOptions({$refOptions})
    expect(validate({resolve: {http: false, db: {}}, parse: {}, dereference: {maxDepth: 9}})).not.toThrow()
    expect(validate({parse: {text: {encoding: 'latin1'}}})).toThrow('no option $refOptions.parse.text.encoding')
    expect(validate({continueOnError: undefined, dereference: {onCircular: undefined}})).not.toThrow()
    expect(validate({continueOnError: true})).toThrow('There is no option $refOptions.continueOnError.')
    expect(validate({dereference: {onCircular: () => undefined}})).toThrow(
      'There is no option $refOptions.dereference.onCircular.',
    )
    expect(validate({dereference: {circular: 'ignore'}})).toThrow('to be a boolean, but was given "ignore"')
  })

  test('style', () => {
    const validate = (style: object) => () => validateOptions({style})
    expect(validate({printWidth: Infinity, semi: undefined, tabWidth: 0, parser: 'babel'})).not.toThrow()
    expect(validate({semi: 'false'})).toThrow('Expected options.style.semi to be a boolean, but was given "false".')
    expect(validate({tabWidth: 1.5})).toThrow('Expected options.style.tabWidth to be a whole number')
    expect(validate({printWidth: -1})).toThrow('Expected options.style.printWidth to be a whole number')
    expect(validate({trailingComma: true})).toThrow(
      'Expected options.style.trailingComma to be one of all, es5, none, but was given true.',
    )
  })
})
