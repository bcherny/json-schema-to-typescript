import {describe, expect, test} from 'bun:test'
import {cloneDeep} from 'lodash'
import {compile, JSONSchema} from '../src'
import {hasOnly} from './e2eCases'

const suite = hasOnly() ? describe.skip : describe

/*
 * References as the specification has them: its own examples, each with a link to the section that
 * gives it. (The official test suite covers the same ground schema by schema: see test/conformance.)
 */

const DRAFT_2020_12 = 'https://json-schema.org/draft/2020-12/json-schema-core'
const DRAFT_2019_09 = 'https://json-schema.org/draft/2019-09/json-schema-core'
const DRAFT_07 = 'https://json-schema.org/draft-07/json-schema-core'
const DRAFT_04 = 'https://json-schema.org/draft-04/json-schema-core'

/** What the schemas in an example are told apart by: the examples leave them empty */
function label(schema: any, at: string[]): void {
  Object.assign(
    at.reduce((node, key) => node[key], schema),
    {const: at.length ? `#/${at.join('/')}` : '#'},
  )
}

/** The type a `$ref` to `uri` gives in `schema`, from a property that is added to it for the purpose */
async function typeOf(schema: any, uri: string): Promise<string | undefined> {
  const input: JSONSchema = {...cloneDeep(schema), type: 'object', properties: {ref: {$ref: uri}}}
  const output = await compile(input, 'Root', {bannerComment: ''})
  const type = /^ {2}ref\?: (.*);$/m.exec(output)?.[1]
  // What it is, where it has a name; or its name, where that is an interface's
  return new RegExp(`^export type ${type} =\\s*(.*);$`, 'm').exec(output)?.[1] ?? type
}

/** @param uris the URIs the specification lists for each schema, by where that is */
function identifies(example: JSONSchema, uris: Record<string, string[]>): void {
  const schema = cloneDeep(example)
  const paths = Object.keys(uris).map(_ => _.split('/').slice(1))
  paths.filter(_ => _.length).forEach(_ => label(schema, _))
  for (const [pointer, list] of Object.entries(uris)) {
    for (const uri of list) {
      test(`${uri} is ${pointer}`, async () => {
        expect(await typeOf(schema, uri)).toBe(pointer === '#' ? 'Root' : `"${pointer}"`)
      })
    }
  }
}

suite(`$id and $anchor, 2020-12: ${DRAFT_2020_12}#appendix-A`, () =>
  identifies(
    {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      $id: 'https://example.com/root.json',
      title: 'Root',
      $defs: {
        A: {$anchor: 'foo'},
        B: {
          $id: 'other.json',
          $defs: {
            X: {$anchor: 'bar'},
            Y: {$id: 't/inner.json', $anchor: 'bar'},
          },
        },
        C: {$id: 'urn:uuid:ee564b8a-7a87-4125-8c96-e9f123d6766f'},
      },
    },
    {
      '#': ['https://example.com/root.json', 'https://example.com/root.json#'],
      '#/$defs/A': ['https://example.com/root.json#foo', 'https://example.com/root.json#/$defs/A'],
      '#/$defs/B': [
        'https://example.com/other.json',
        'https://example.com/other.json#',
        'https://example.com/root.json#/$defs/B',
      ],
      '#/$defs/B/$defs/X': [
        'https://example.com/other.json#bar',
        'https://example.com/other.json#/$defs/X',
        'https://example.com/root.json#/$defs/B/$defs/X',
      ],
      '#/$defs/B/$defs/Y': [
        'https://example.com/t/inner.json#bar',
        'https://example.com/t/inner.json#',
        'https://example.com/other.json#/$defs/Y',
        'https://example.com/root.json#/$defs/B/$defs/Y',
      ],
      '#/$defs/C': [
        'urn:uuid:ee564b8a-7a87-4125-8c96-e9f123d6766f',
        'urn:uuid:ee564b8a-7a87-4125-8c96-e9f123d6766f#',
        'https://example.com/root.json#/$defs/C',
      ],
    },
  ),
)

suite(`$id, draft 7: ${DRAFT_07}#idExamples`, () =>
  identifies(
    {
      $schema: 'http://json-schema.org/draft-07/schema#',
      $id: 'http://example.com/root.json',
      title: 'Root',
      definitions: {
        A: {$id: '#foo'},
        B: {
          $id: 'other.json',
          definitions: {
            X: {$id: '#bar'},
            Y: {$id: 't/inner.json'},
          },
        },
        C: {$id: 'urn:uuid:ee564b8a-7a87-4125-8c96-e9f123d6766f'},
      },
    },
    {
      '#': ['http://example.com/root.json', 'http://example.com/root.json#'],
      '#/definitions/A': ['http://example.com/root.json#foo', 'http://example.com/root.json#/definitions/A'],
      '#/definitions/B': [
        'http://example.com/other.json',
        'http://example.com/other.json#',
        'http://example.com/root.json#/definitions/B',
      ],
      '#/definitions/B/definitions/X': [
        'http://example.com/other.json#bar',
        'http://example.com/other.json#/definitions/X',
        'http://example.com/root.json#/definitions/B/definitions/X',
      ],
      '#/definitions/B/definitions/Y': [
        'http://example.com/t/inner.json',
        'http://example.com/t/inner.json#',
        'http://example.com/other.json#/definitions/Y',
        'http://example.com/root.json#/definitions/B/definitions/Y',
      ],
      '#/definitions/C': [
        'urn:uuid:ee564b8a-7a87-4125-8c96-e9f123d6766f',
        'urn:uuid:ee564b8a-7a87-4125-8c96-e9f123d6766f#',
        'http://example.com/root.json#/definitions/C',
      ],
    },
  ),
)

suite('id, draft 4', () => {
  test(`a $ref to the id of a subschema: ${DRAFT_04}#rfc.section.7.2.3`, async () => {
    const schema: JSONSchema = {
      $schema: 'http://json-schema.org/draft-04/schema#',
      id: 'http://my.site/myschema#',
      definitions: {
        schema1: {id: 'schema1', type: 'integer'},
        schema2: {type: 'array', items: {$ref: 'schema1'}},
      },
    }
    expect(await compile({...schema, properties: {a: {$ref: '#/definitions/schema2'}}}, 'Root', {bannerComment: ''}))
      .toBe(`export type Schema1 = number;
export type Schema2 = Schema1[];

export interface HttpMySiteMyschema {
  a?: Schema2;
  [k: string]: unknown;
}
`)
  })

  test(`a $ref to an id that is a fragment: ${DRAFT_04}#rfc.section.7.2.4`, async () => {
    const schema = {
      $schema: 'http://json-schema.org/draft-04/schema#',
      title: 'Root',
      id: 'http://some.site/schema#',
      not: {$ref: '#inner'},
      definitions: {schema1: {id: '#inner', type: 'boolean'}},
    }
    expect(await typeOf(schema, '#inner')).toBe('boolean')
  })
})

suite('what surrounds a $ref', () => {
  const targets = {
    inner: {$id: 'http://example.com/inner/target.json', const: 'from the $id beside the $ref'},
    outer: {$id: 'http://example.com/target.json', const: 'from the $id around it'},
  }
  test(`from 2019-09 an $id beside it is its base URI: ${DRAFT_2020_12}#ref`, async () => {
    const schema = {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      $id: 'http://example.com/root.json',
      $defs: {...targets, holder: {$id: 'inner/', $ref: 'target.json'}},
    }
    expect(await typeOf(schema, '#/$defs/holder')).toContain('beside')
  })

  test(`up to draft 7 it is ignored: ${DRAFT_07}#rfc.section.8.3`, async () => {
    const schema = {
      $schema: 'http://json-schema.org/draft-07/schema#',
      $id: 'http://example.com/root.json',
      definitions: {...targets, holder: {$id: 'inner/', $ref: 'target.json'}},
    }
    expect(await typeOf(schema, '#/definitions/holder')).toContain('around')
  })

  test(`"id" is a keyword up to draft 4, and "$id" from draft 6: ${DRAFT_07}#id-keyword`, async () => {
    const definitions = {a: {id: 'item', const: 'id'}, b: {$id: 'item', const: '$id'}}
    const draft = (_: string) => ({$schema: `http://json-schema.org/draft-0${_}/schema#`, definitions})
    expect(await typeOf(draft('4'), 'item')).toBe('"id"')
    expect(await typeOf(draft('6'), 'item')).toBe('"$id"')
    expect(await typeOf(draft('7'), 'item')).toBe('"$id"')
  })
})

/** `tree` and `strict-tree`, bundled in one document (as section 9.3.1 of 2020-12 says to) */
function trees(keywords: {anchor: JSONSchema; ref: JSONSchema}, strict: boolean): JSONSchema {
  const tree: JSONSchema = {
    $id: 'https://example.com/tree',
    title: 'Tree',
    ...keywords.anchor,
    type: 'object',
    properties: {data: {}, children: {type: 'array', items: keywords.ref}},
  }
  return strict
    ? {
        $id: 'https://example.com/strict-tree',
        title: 'StrictTree',
        ...keywords.anchor,
        $ref: 'tree',
        unevaluatedProperties: false,
        $defs: {tree},
      }
    : tree
}

for (const [name, link, $schema, keywords] of [
  [
    '$dynamicRef',
    `${DRAFT_2020_12}#recursive-example`,
    'https://json-schema.org/draft/2020-12/schema',
    {anchor: {$dynamicAnchor: 'node'}, ref: {$dynamicRef: '#node'}},
  ],
  [
    '$recursiveRef',
    `${DRAFT_2019_09}#recursive-example`,
    'https://json-schema.org/draft/2019-09/schema',
    {anchor: {$recursiveAnchor: true}, ref: {$recursiveRef: '#'}},
  ],
] as const) {
  suite(`${name}: ${link}`, () => {
    const children = async (schema: JSONSchema) =>
      /children\?: (.*);/.exec(await compile({$schema, ...schema}, 'Root', {bannerComment: ''}))?.[1]

    test('the children of a tree are trees', async () => {
      expect(await children(trees(keywords, false))).toBe('Tree[]')
    })

    test('the children of a strict tree are strict trees', async () => {
      expect(await children(trees(keywords, true))).toBe('StrictTree[]')
    })

    test('without the anchor in the tree it is a $ref, and they are trees', async () => {
      const strict = trees(keywords, true)
      const {$dynamicAnchor, ...tree} = strict.$defs!.tree as JSONSchema
      delete tree.$recursiveAnchor
      const plain = {...tree, ...($dynamicAnchor && {$anchor: $dynamicAnchor})}
      expect(await children({...strict, $defs: {tree: plain}})).toBe('Tree[]')
    })
  })
}

suite(`$schema of an embedded schema: ${DRAFT_2020_12}#section-8.1.1`, () => {
  const embed = (embedded: JSONSchema): JSONSchema => ({
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    title: 'Root',
    $defs: {embedded},
  })

  test('in draft 7, an $id beside a $ref does not count', async () => {
    const old = {
      $schema: 'http://json-schema.org/draft-07/schema#',
      $id: 'https://example.com/old/',
      definitions: {
        a: {$id: 'https://example.com/other/', $ref: 't'},
        right: {$id: 't', const: 'right'},
        wrong: {$id: 'https://example.com/other/t', const: 'wrong'},
      },
    }
    expect(await typeOf(embed(old), 'https://example.com/old/#/definitions/a')).toBe('"right"')
  })

  test('in draft 4, `id` is what `$id` is later', async () => {
    const old = {
      $schema: 'http://json-schema.org/draft-04/schema#',
      id: 'https://example.com/old',
      definitions: {x: {id: '#x', enum: ['x']}},
    }
    expect(await typeOf(embed(old), 'https://example.com/old#x')).toBe('"x"')
  })
})
