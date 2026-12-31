// One function per library: takes `{schema}` and returns TypeScript source that exports the
// schema's type as `Root`. Used by compare.mjs, and by test/conformance/run.js --compiler.
const {readFileSync} = require('node:fs')
const {join} = require('node:path')
const {pathToFileURL} = require('node:url')

const PACKAGES = join(__dirname, '..', '..', 'node_modules', '.cache', 'compare', 'node_modules')
const load = name => require(join(PACKAGES, name))

// ---------------------------------------------------------------- json-schema-to-typescript

/** Only for the real schemas, which are all objects: the title names the root type */
const ours = ({schema}) =>
  require(join(__dirname, '..', '..', 'dist', 'src')).compile({...schema, title: 'Root'}, 'Root')

// ---------------------------------------------------------------- quicktype

async function runQuicktype(schema, rendererOptions) {
  const {InputData, JSONSchemaInput, JSONSchemaStore, quicktype} = load('quicktype-core')
  class NoRemotes extends JSONSchemaStore {
    fetch(address) {
      throw new Error(`${address} is outside the schema`)
    }
  }
  const input = new JSONSchemaInput(new NoRemotes())
  await input.addSource({name: 'Root', schema: JSON.stringify(schema)})
  const inputData = new InputData()
  inputData.addInput(input)
  return (await quicktype({inputData, lang: 'typescript', rendererOptions})).lines.join('\n')
}

const quicktypeSource = ({schema}) => runQuicktype(schema, {'just-types': 'true'})

async function quicktype({schema}) {
  const types = await quicktypeSource({schema})
  // Without `just-types` it also writes a converter, whose signature is the only place that has the
  // whole type of a root that isn't one named type, such as `RootObject | string`
  const [, root] = (await runQuicktype(schema, {})).match(/ toRoot\(json: string\): (.+) \{$/m)
  // Its converter turns `date-time` strings into Dates. The suite's values are JSON, so take the string
  const source = `type Date = string\n${types}`
  if (/^export (interface|type) Root\b/m.test(types)) return source
  if (/^type Root\b/m.test(types)) return source.replace(/^type Root\b/m, 'export type Root')
  return `${source}\nexport type Root = ${root}`
}

// ---------------------------------------------------------------- json-schema-to-ts

/** It has no output: the type is computed from the schema by TypeScript, wherever it is used */
const jsonSchemaToTs =
  options =>
  ({schema}) =>
    `import type {FromSchema} from ${JSON.stringify(join(PACKAGES, 'json-schema-to-ts'))}
const schema = ${JSON.stringify(schema)
      .replace(/\u2028/g, '\\u2028')
      .replace(/\u2029/g, '\\u2029')} as const
export type Root = FromSchema<typeof schema${options ? `, ${options}` : ''}>`

// ---------------------------------------------------------------- openapi-typescript

const HOLDS_VALUES = new Set(['const', 'default', 'enum', 'example', 'examples'])
const HOLDS_SCHEMAS_BY_NAME = new Set(['$defs', 'definitions', 'dependentSchemas', 'patternProperties', 'properties'])

/** `#/definitions/Foo` and `#/$defs/Foo` move to `#/components/schemas/Foo`, and the rest of the schema to `…/Root` */
const moveRef = ref =>
  /^#\/(\$defs|definitions)\//.test(ref)
    ? ref.replace(/^#\/[^/]+/, '#/components/schemas')
    : ref.replace(/^#(?=\/|$)/, '#/components/schemas/Root')

const mapValues = (object, f) => Object.fromEntries(Object.entries(object).map(([k, v]) => [k, f(v, k)]))

function moveRefs(schema) {
  if (Array.isArray(schema)) return schema.map(moveRefs)
  if (!schema || typeof schema !== 'object') return schema
  return mapValues(schema, (value, key) => {
    if (key === '$ref' && typeof value === 'string') return moveRef(value)
    if (key === 'discriminator' && value.mapping) return {...value, mapping: mapValues(value.mapping, moveRef)}
    if (HOLDS_VALUES.has(key)) return value
    if (HOLDS_SCHEMAS_BY_NAME.has(key)) return mapValues(value, moveRefs)
    return moveRefs(value)
  })
}

/** Puts a schema and its definitions into an OpenAPI 3.1 document, the only input it takes */
function toOpenAPI(schema) {
  const {$schema, $defs, definitions, ...root} = typeof schema === 'object' ? schema : {}
  return {
    openapi: '3.1.0',
    info: {title: 'Root', version: '1'},
    paths: {},
    components: {
      schemas: {
        ...mapValues({...definitions, ...$defs}, moveRefs),
        Root: typeof schema === 'object' ? moveRefs(root) : schema,
      },
    },
  }
}

async function openapiTypescriptApi(document, options) {
  const {default: openapiTS, astToString} = await import(
    pathToFileURL(join(PACKAGES, 'openapi-typescript', 'dist', 'index.mjs'))
  )
  return astToString(await openapiTS(document, {silent: true, ...options}))
}

const openapiTypescript =
  options =>
  async ({schema}) =>
    `${await openapiTypescriptApi(toOpenAPI(schema), options)}
export type Root = components["schemas"]["Root"]`

const version = name => JSON.parse(readFileSync(join(PACKAGES, name, 'package.json'), 'utf8')).version

module.exports = {
  PACKAGES,
  jsonSchemaToTs: jsonSchemaToTs(''),
  jsonSchemaToTsAllKeywords: jsonSchemaToTs('{parseNotKeyword: true; parseIfThenElseKeywords: true}'),
  openapiTypescript: openapiTypescript({}),
  /** Takes an OpenAPI document: for test/apis/run.js --compiler */
  openapiTypescriptApi: document => openapiTypescriptApi(document),
  openapiTypescriptOpen: openapiTypescript({additionalProperties: true}),
  openapiTypescriptLoose: openapiTypescript({additionalProperties: true, defaultNonNullable: false}),
  ours,
  quicktype,
  quicktypeSource,
  version,
}
