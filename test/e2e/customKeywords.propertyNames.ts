/**
 * Properties can have the name of a keyword that holds data, also in schemas under a key this tool doesn't
 * know: each `$ref` here leads to the one `Foo`, whatever is beside it.
 */
const list = () => ({type: 'array', items: {$ref: '#/definitions/Foo', description: 'One of them'}})
const nullable = () => ({$ref: '#/definitions/Foo', nullable: true})

export const input = {
  title: 'CustomKeywordsPropertyNames',
  type: 'object',
  properties: {
    op: {$ref: '#/components/schemas/Op'},
    data: {$ref: '#/components/schemas/properties'},
    moreData: {$ref: '#/schemas/dependencies'},
  },
  components: {
    schemas: {
      // not a map of schemas, so its `enum` is data.
      properties: {enum: [{description: 'd', nullable: true, $ref: '#/definitions/Foo'}, 'z']},
      Op: {
        type: 'object',
        properties: {
          const: list(),
          default: nullable(),
          enum: list(),
          examples: nullable(),
          ok: list(),
          okToo: nullable(),
        },
      },
    },
  },
  // nor is this one, though each of its values could be a schema
  schemas: {
    dependencies: {const: {description: 'd', $ref: '#/definitions/Foo'}},
  },
  definitions: {
    Foo: {type: 'object', properties: {a: {type: 'string'}}},
  },
}
