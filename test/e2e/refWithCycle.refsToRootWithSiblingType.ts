/**
 * `$ref`s back to the schema they are in, each with a `type` beside it, as Renovate's config schema has
 * them. They are all the one type: @apidevtools/json-schema-ref-parser 16.0.5 and later copy the whole
 * schema for each instead (`Config1`, `Config2`...), so package.json doesn't allow those versions.
 */
export const input = {
  title: 'Config',
  type: 'object',
  properties: {
    name: {type: 'string'},
    parent: {$ref: '#'},
    major: {type: 'object', description: 'Settings for major updates', default: {}, $ref: '#'},
    minor: {type: 'object', description: 'Settings for minor updates', default: {}, $ref: '#'},
  },
  additionalProperties: false,
}
