# API

```js
import {writeFileSync} from 'node:fs'
import {compile, compileFiles, compileFromFile} from 'json-schema-to-typescript'

// compile a file
writeFileSync('foo.d.ts', await compileFromFile('foo.json'))

// compile an object; the name is used if the schema has no `title` or `$id`
const schema = {type: 'object', properties: {age: {type: 'integer'}}}
const ts = await compile(schema, 'Person', {additionalProperties: false})

// compile several files that import from each other, like --imports in the CLI
const [address, person] = await compileFiles([
  {filename: 'schemas/address.json', outputPath: 'types/address.d.ts'},
  {filename: 'schemas/person.json', outputPath: 'types/person.d.ts'},
])
```

Each function takes [options](options.md) as its last argument, and resolves to TypeScript source: a string, or for `compileFiles` one string per file, in order. None of them writes files: `outputPath` is only used to work out the import paths.

For a complete program, see the [example](../example).

## In a browser

The library uses Node.js modules (`fs`, `path`, `url` and `util`), so bundle it with a tool that replaces them, such as [Bun](https://bun.sh/docs/bundler) with `target: 'browser'`. It also reads `process`, which you set before you import it:

```js
// process.js: import this file first
globalThis.process = {env: {}, cwd: () => '/'}
```

The [playground](../playground) works this way.
