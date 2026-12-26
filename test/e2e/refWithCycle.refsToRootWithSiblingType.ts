/**
 * `$ref`s back to the schema they are in, each with a `type` beside it, as Renovate's config schema has
 * them. How many copies of the type this makes depends on the release of
 * @apidevtools/json-schema-ref-parser: up to 16.0.4 it made none after a `$ref` with nothing beside it.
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
