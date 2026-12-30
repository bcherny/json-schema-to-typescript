# API

Three functions generate types from code: `compile` takes a schema, `compileFromFile` a file, and `compileFiles` several files.

```js
import {writeFileSync} from 'node:fs'
import {compile, compileFiles, compileFromFile} from 'json-schema-to-typescript'

// a file
writeFileSync('foo.d.ts', await compileFromFile('foo.json'))

// a schema. The name of the type is Person, unless the schema has a `title`
const schema = {type: 'object', properties: {age: {type: 'integer'}}}
const ts = await compile(schema, 'Person', {additionalProperties: false})

// several files, whose types import each other
const [address, person] = await compileFiles([
  {filename: 'schemas/address.json', outputPath: 'types/address.d.ts'},
  {filename: 'schemas/person.json', outputPath: 'types/person.d.ts'},
])
```

- Each returns a promise for TypeScript code, as a string. `compileFiles` returns one string per file, in the same order.
- None of them writes files. `compileFiles` needs each `outputPath` to know what to write in the imports.
- The last argument of each is for [options](options.md).

Here is a [complete example](https://github.com/bcherny/json-schema-to-typescript/tree/master/example).

## OpenAPI documents

`compile` and `compileFromFile` also take [OpenAPI](openapi.md) files, which describe web APIs:

```js
import {compileFromFile} from 'json-schema-to-typescript'

const ts = await compileFromFile('openapi.yaml')
```

## In a browser

`compile` also works in a browser. Bundlers such as Vite, esbuild and webpack need no settings for it:

```js
import {compile} from 'json-schema-to-typescript'

const ts = await compile({type: 'object', properties: {pet: {$ref: 'pet.json'}}}, 'Owner', {
  cwd: 'https://example.com/schemas', // where to find pet.json
})
```

- `compileFromFile` and `compileFiles` read files, so they only work in Node.js.
- If a schema points to a URL, the browser downloads it. The other site has to [allow that](https://developer.mozilla.org/docs/Web/HTTP/Guides/CORS). Of the [options for downloads](options.md#refs-to-other-files), only `headers` and `timeout` work.
- A large schema can freeze the page for a moment. To avoid that, compile in a [web worker](https://developer.mozilla.org/docs/Web/API/Web_Workers_API), as the [playground](https://github.com/bcherny/json-schema-to-typescript/tree/master/playground) does.
