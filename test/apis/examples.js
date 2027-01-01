/**
 * The examples in an OpenAPI document, each with the type that it should fit. See README.md.
 */
const Ajv = require('ajv')
const Ajv2020 = require('ajv/dist/2020')

const METHODS = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace']

/** Where the examples start in the code that `codeOf` writes: one to a line */
const FIRST_LINE = 3

module.exports = {codeOf, examplesOf, FIRST_LINE, validatorFor, withoutUnlisted}

const isObject = _ => typeof _ === 'object' && _ !== null && !Array.isArray(_)
const entries = _ => (isObject(_) ? Object.entries(_).filter(([key]) => !key.startsWith('x-')) : [])
const index = (type, key) => `${type}[${JSON.stringify(key)}]`
const inside = (type, key) => index(`NonNullable<${type}>`, key)
const listOf = _ => (Array.isArray(_) ? _ : [])

/** The part of a document that a `$ref` leads to, and where it is */
function follow(document, node, at) {
  for (let hops = 0; hops < 10 && isObject(node) && typeof node.$ref === 'string'; hops++) {
    if (!node.$ref.startsWith('#/')) return []
    at = keysOf(node.$ref)
    node = at.reduce((parent, key) => (Object.hasOwn(Object(parent), key) ? parent[key] : undefined), document)
  }
  return isObject(node) ? [node, at] : []
}

const keysOf = $ref =>
  $ref
    .slice(2)
    .split('/')
    .map(_ => decodeURIComponent(_).replaceAll('~1', '/').replaceAll('~0', '~'))
const pointerTo = keys =>
  keys.map(_ => `/${encodeURIComponent(String(_).replaceAll('~', '~0').replaceAll('/', '~1'))}`).join('')

/** `{type, value, at, schemaAt}` for each: the code of its type, where it is, and where its schema is as a list of keys */
function examplesOf(document) {
  const examples = []
  const add = (type, value, at, schemaAt) => examples.push({type, value, at: at.join('/'), schemaAt})
  /** Those in a schema, but not in the ones that it refers to. If it is in an `allOf`, its own are only a part of a value */
  const visitSchema = (schema, type, at, isPart = false) => {
    if (!isObject(schema)) return
    if (!isPart && Object.hasOwn(schema, 'example')) add(type, schema.example, [...at, 'example'], at)
    if (!isPart) listOf(schema.examples).forEach((_, i) => add(type, _, [...at, 'examples', i], at))
    listOf(schema.allOf).forEach((_, i) => visitSchema(_, type, [...at, 'allOf', i], true))
    const hasBoth = isObject(schema.properties) && isObject(schema.items)
    const may = _ => (schema.type === undefined ? !hasBoth : [schema.type].flat().includes(_))
    if (may('object')) {
      for (const [key, property] of Object.entries(Object(schema.properties))) {
        visitSchema(property, inside(type, key), [...at, 'properties', key])
      }
      visitSchema(schema.additionalProperties, `NonNullable<${type}>[string]`, [...at, 'additionalProperties'])
    }
    if (may('array')) visitSchema(schema.items, `NonNullable<${type}>[number]`, [...at, 'items'])
  }

  /** Those of something with a `schema`: the content of a request or a response, a parameter or a header */
  const visitMedia = (media, type, at) => {
    if (!isObject(media?.schema)) return
    const schemaAt = [...at, 'schema']
    if (Object.hasOwn(media, 'example')) add(type, media.example, [...at, 'example'], schemaAt)
    for (const [key, found] of Object.entries(Object(media.examples))) {
      // (several responses can share one of `components.examples`, and it may fit only some. So this says where it is used)
      const [example] = follow(document, found, [])
      if (example && Object.hasOwn(example, 'value')) add(type, example.value, [...at, 'examples', key, 'value'], schemaAt)
    }
    visitSchema(media.schema, type, schemaAt)
  }

  const visitBody = (found, type, foundAt) => {
    const [body, at] = follow(document, found, foundAt)
    if (!body) return
    for (const [key, media] of entries(body.content)) {
      visitMedia(media, index(inside(type, 'content'), key), [...at, 'content', key])
    }
    for (const [key, header] of entries(body.headers)) {
      const [target, headerAt] = follow(document, header, [...at, 'headers', key])
      visitMedia(target, inside(index(type, 'headers'), key), headerAt)
    }
  }

  for (const [name, schema] of Object.entries(Object(document.components?.schemas))) {
    visitSchema(schema, `components["schemas"][${JSON.stringify(name)}]`, ['components', 'schemas', name])
  }
  for (const [path, item] of entries(document.paths)) {
    for (const method of METHODS.filter(_ => isObject(item[_]))) {
      const operation = item[method]
      const type = `paths[${JSON.stringify(path)}]["${method}"]`
      const at = ['paths', path, method]
      const parameters = (Array.isArray(operation.parameters) ? operation.parameters : []).entries()
      for (const [i, found] of parameters) {
        const [parameter, parameterAt] = follow(document, found, [...at, 'parameters', i])
        if (parameter) {
          visitMedia(parameter, inside(inside(`${type}["parameters"]`, parameter.in), parameter.name), parameterAt)
        }
      }
      if (operation.requestBody) visitBody(operation.requestBody, `${type}["requestBody"]`, [...at, 'requestBody'])
      for (const [status, response] of entries(operation.responses)) {
        const key = /^\d+$/.test(status) ? status : JSON.stringify(status)
        visitBody(response, `${type}["responses"][${key}]`, [...at, 'responses', status])
      }
    }
  }
  return examples
}

function codeOf(examples, file) {
  return [
    `import type {components, paths} from './${file}'`,
    // (TypeScript doesn't look for unlisted properties in an argument that a type parameter is for)
    'declare function fits<T>(): <U extends T>(value: U) => void',
    ...examples.map(({type, value}) => `fits<${type}>()(${literal(value)})`),
    'export {}',
    '',
  ].join('\n')
}

const literal = value => JSON.stringify(value).replaceAll('\u2028', '\\u2028').replaceAll('\u2029', '\\u2029')

/**
 * An example without the properties that its schema doesn't list, at any depth. (Our types for an API leave these out on
 * purpose, so TypeScript can reject one that has them)
 */
function withoutUnlisted(document, {schemaAt, value}) {
  const strip = (value, schemas) => {
    const all = partsOf(document, schemas)
    if (typeof value !== 'object' || value === null || all.some(_ => _.enum || Object.hasOwn(_, 'const'))) return value
    if (Array.isArray(value)) {
      return value.map((_, i) => strip(_, all.flatMap(({items, prefixItems}) => listOf(prefixItems)[i] ?? items ?? [])))
    }
    const listed = all.filter(_ => Object.keys(Object(_.properties)).length)
    const others = all.map(_ => _.additionalProperties).filter(Boolean)
    const isOpen = !listed.length || others.length > 0 || all.some(_ => _.patternProperties)
    return Object.fromEntries(
      Object.entries(value).flatMap(([key, held]) => {
        const own = listed.filter(_ => Object.hasOwn(_.properties, key)).map(_ => _.properties[key])
        return own.length || isOpen ? [[key, strip(held, own.length ? own : others)]] : []
      }),
    )
  }
  return strip(value, [schemaAt.reduce((parent, key) => parent[key], document)])
}

/** The schemas that these refer to or are made of */
function partsOf(document, schemas) {
  const parts = new Set(schemas.filter(isObject))
  for (const part of parts) {
    const [target] = part.$ref ? follow(document, part, []) : []
    const members = [target, ...listOf(part.allOf), ...listOf(part.anyOf), ...listOf(part.oneOf)]
    members.filter(isObject).forEach(_ => parts.add(_))
  }
  return [...parts]
}

/**
 * A function that says whether an example fits its schema, according to Ajv. If Ajv can't read the schema, it doesn't, and
 * `unread` gets the place of that schema
 */
function validatorFor(document, unread = new Set()) {
  const is30 = String(document.openapi).startsWith('3.0')
  const ajv = new (is30 ? Ajv : Ajv2020)({
    ...{strict: false, validateFormats: false, validateSchema: false, logger: false, unicodeRegExp: false},
  })
  /** Where a schema is after `toJSONSchema`, which puts one that is `nullable` in an `anyOf` */
  const movedTo = keys => {
    let node = document
    return keys.flatMap(key => {
      const isWrapped = node?.nullable === true
      node = Object.hasOwn(Object(node), key) ? node[key] : undefined
      return isWrapped ? ['anyOf', 0, key] : [key]
    })
  }
  ajv.addSchema({$id: 'https://api.example/', ...toJSONSchema(document, is30, movedTo)})
  const known = new Map()
  return ({schemaAt, value}) => {
    const pointer = pointerTo(movedTo(schemaAt))
    if (!known.has(pointer)) known.set(pointer, compile(`https://api.example/#${pointer}`))
    return known.get(pointer)(value)
  }
  function compile($ref) {
    try {
      return ajv.compile({$ref})
    } catch {
      unread.add($ref)
      return () => false // such as a `pattern` that isn't JavaScript's, or a `$ref` that leads nowhere
    }
  }
}

/** The document with schemas that Ajv reads as we do. It takes those of OpenAPI 3.0 for draft 7 */
function toJSONSchema(node, is30, movedTo, isMap = false) {
  if (Array.isArray(node)) return node.map(_ => toJSONSchema(_, is30, movedTo))
  if (!isObject(node)) return node
  const copy = {}
  for (const [key, value] of Object.entries(node)) {
    if (['id', '$id'].includes(key) && typeof value === 'string') continue
    const isData = !isMap && ['enum', 'required'].includes(key)
    copy[key] = isData ? value : toJSONSchema(value, is30, movedTo, !isMap && ['properties', 'schemas'].includes(key))
  }
  if (isMap) return copy
  if (typeof copy.$ref === 'string' && copy.$ref.startsWith('#/')) copy.$ref = `#${pointerTo(movedTo(keysOf(copy.$ref)))}`
  // (we take what lists properties for an object, and what has items for a list)
  if (!Object.hasOwn(copy, 'type') && !Object.hasOwn(copy, '$ref')) {
    if (['additionalProperties', 'properties', 'required'].some(_ => typeof copy[_] === 'object')) copy.type = 'object'
    else if (isObject(copy.items)) copy.type = 'array'
  }
  for (const [exclusive, limit] of [
    ['exclusiveMinimum', 'minimum'],
    ['exclusiveMaximum', 'maximum'],
  ]) {
    if (!is30 || typeof copy[exclusive] !== 'boolean') continue
    if (copy[exclusive]) {
      copy[exclusive] = copy[limit]
      delete copy[limit]
    } else delete copy[exclusive]
  }
  const {nullable, ...rest} = copy
  return nullable === true ? {anyOf: [rest, {type: 'null'}]} : rest
}
