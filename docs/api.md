# API

```js
import {writeFileSync} from 'node:fs'
import {compile, compileFiles, compileFromFile} from 'json-schema-to-typescript'

// compile a file
writeFileSync('foo.d.ts', await compileFromFile('foo.json'))

// compile an object, or an imported .json file; the name is used if the schema has no `title`
const schema = {type: 'object', properties: {age: {type: 'integer'}}}
const ts = await compile(schema, 'Person', {additionalProperties: false})

// compile several files that import from each other, like --imports in the CLI
const [address, person] = await compileFiles([
  {filename: 'schemas/address.json', outputPath: 'types/address.d.ts'},
  {filename: 'schemas/person.json', outputPath: 'types/person.d.ts'},
])
```

Each function takes [options](options.md) as its last argument, and resolves to TypeScript source: a string, or for `compileFiles` one string per file, in order. None of them writes files: `outputPath` is only used to work out the import paths.

For a complete program, see the [example](https://github.com/bcherny/json-schema-to-typescript/tree/master/example).

## OpenAPI documents

`compile` and `compileFromFile` also take an [OpenAPI](openapi.md) document, and type its paths too:

```js
import {compileFromFile} from 'json-schema-to-typescript'

const ts = await compileFromFile('openapi.yaml')
```

## In a browser

`compile` works in browsers as it is. Bundlers such as esbuild, Vite and webpack need no plugins or settings for it:

```js
import {compile} from 'json-schema-to-typescript'

const ts = await compile({type: 'object', properties: {pet: {$ref: 'pet.json'}}}, 'Owner', {
  cwd: 'https://example.com/schemas', // where to find pet.json
})
```

- `compileFromFile` and `compileFiles` read files, so they only work in Node.js.
- `$ref`s to URLs are downloaded with `fetch`, so the other site has to [allow it](https://developer.mozilla.org/docs/Web/HTTP/Guides/CORS). Only the `headers` and `timeout` [options](options.md#refs-to-other-files) for downloads have an effect.
- A large schema can keep the page busy for a moment. To avoid that, compile in a [web worker](https://developer.mozilla.org/docs/Web/API/Web_Workers_API), as the [playground](https://github.com/bcherny/json-schema-to-typescript/tree/master/playground) does.
