# API

```js
import {writeFileSync} from 'node:fs'
import {compile, compileAll, compileFiles, compileFromFile} from 'json-schema-to-typescript'

// a file
writeFileSync('foo.d.ts', await compileFromFile('foo.json'))

// a URL, also on your own machine
writeFileSync('api.ts', await compileFromFile('http://localhost:3000/openapi.json'))

// a schema. The name of the type is Person, unless the schema has a `title`
const schema = {type: 'object', properties: {age: {type: 'integer'}}}
const ts = await compile(schema, 'Person', {additionalProperties: false})

// several schemas, into one text. Each type gets the name that you give it here
const types = await compileAll({
  Person: {type: 'object', properties: {home: {$ref: 'Address'}}},
  Address: {type: 'object', properties: {city: {type: 'string'}}},
})

// several files, whose types import each other
const [address, person] = await compileFiles([
  {filename: 'schemas/address.json', outputPath: 'types/address.d.ts'},
  {filename: 'schemas/person.json', outputPath: 'types/person.d.ts'},
])
```

- Each returns TypeScript code as a string, or for `compileFiles` one string per file.
- Use `compileAll` instead of calling `compile` for each schema and joining the texts. If two schemas contain the same type, you get it once. If they contain different types with the same name, you get one named after each schema, such as `PersonKind` and `OrderKind`.
- In `compileAll`, a `$ref` can lead to another schema by its name. The names win over a `title`.
- None of them writes files. `outputPath` only decides the paths in the imports.
- The last argument is for [options](options.md).

Here is a [complete example](https://github.com/bcherny/json-schema-to-typescript/tree/master/example).

## OpenAPI documents

`compile` and `compileFromFile` also take [OpenAPI](openapi.md) files:

```js
import {compileFromFile} from 'json-schema-to-typescript'

const ts = await compileFromFile('openapi.yaml')
```

## In a browser

`compile` and `compileAll` also work in a browser, without settings for your bundler:

```js
import {compile} from 'json-schema-to-typescript'

const ts = await compile({type: 'object', properties: {pet: {$ref: 'pet.json'}}}, 'Owner', {
  cwd: 'https://example.com/schemas', // where to find pet.json
})
```

- `compileFiles` only works in Node.js, because it reads files. `compileFromFile` only takes a URL.
- If a schema refers to another site, that site has to [allow it](https://developer.mozilla.org/docs/Web/HTTP/Guides/CORS). Of the [options for downloads](options.md#refs-to-other-files), only `headers` and `timeout` work.
- A large schema can freeze the page for a moment, unless you compile in a [web worker](https://developer.mozilla.org/docs/Web/API/Web_Workers_API), as the [playground](https://github.com/bcherny/json-schema-to-typescript/tree/master/playground) does.
