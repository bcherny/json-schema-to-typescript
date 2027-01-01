# Command line

[Install](../README.md#installation) the package first. Otherwise, `npx json2ts` downloads an unrelated package.

```sh
# one file (JSON or YAML)
npx json2ts -i foo.json -o foo.d.ts

# from standard input to standard output
cat foo.json | npx json2ts > foo.d.ts

# a directory, or a pattern in quotes: one output for each schema
npx json2ts -i schemas/ -o types/
npx json2ts -i 'schemas/**/*.json' -o types/

# a directory, into one file
npx json2ts -i schemas/ -o types.d.ts

# an OpenAPI file
npx json2ts -i openapi.yaml -o api.ts

# a URL, in quotes
npx json2ts -i 'http://localhost:3000/openapi.json' -o api.ts
```

It prints the names of the types, to import:

```
$ npx json2ts -i person.json -o person.d.ts
Wrote person.d.ts with Person and Address (95 ms)
```

Without installing, you can run the same commands as `npx json-schema-to-typescript`.

## Config file

A config file saves your inputs, outputs and options. `npx json2ts init` creates one. For example:

```js
// json2ts.config.ts
import {defineConfig} from 'json-schema-to-typescript'

export default defineConfig([
  // a file, a directory, a pattern or a URL
  {input: 'schemas', output: 'src/types', additionalProperties: false},

  {input: 'https://json.schemastore.org/prettierrc.json', output: 'src/prettier.d.ts'},

  // or a function that returns a schema
  {
    input: async () => {
      const headers = {authorization: `Bearer ${process.env.API_TOKEN}`}
      return (await fetch('https://example.com/user.json', {headers})).json()
    },
    output: 'src/user.d.ts',
  },

  // or several schemas by name, for one output. This can be a function too
  {schemas: {Id: {type: 'string'}, Count: {type: 'integer'}}, output: 'src/basics.d.ts'},
])
```

Then run `json2ts` without any paths:

```sh
npx json2ts          # generate the types
npx json2ts --watch  # generate them again when a schema or the config changes
npx json2ts --check  # fail if they don't match the schemas, for CI
```

- Each entry takes any of the [options](options.md). A single entry doesn't need the list.
- `imports: true` lets the files of a directory [share types](#share-types-between-files). For an `input` that is a function, `name` is the type's name if the schema has no `title`.
- Run `json2ts` in the directory of the config. Paths start there too. The file can be `json2ts.config.ts`, `.mts`, `.js` or `.mjs`.
- [Node.js runs the config](https://nodejs.org/api/typescript.html) without compiling it, so TypeScript enums and the `paths` in your `tsconfig.json` don't work there.
- The config is code. Don't run `json2ts` without an input in a directory that you don't trust.

### With Vite

The plugin generates the types in your config file before each build, and when a schema changes during development.

```js
// vite.config.ts
import {defineConfig} from 'vite'
import {vitePlugin as json2ts} from 'json-schema-to-typescript'

export default defineConfig({plugins: [json2ts()]})
```

Put the config file in Vite's `root`, or in the directory where you run Vite.

### Without the config file

If you pass an input or any other flag, `json2ts` ignores the config file. For standard input, pass a dash: `cat foo.json | npx json2ts - > foo.d.ts`.

## A schema at a URL

`json2ts` can read the schema from a server, also one on your own machine:

```sh
npx json2ts -i 'http://localhost:3000/openapi.json' -o api.ts --watch
```

- With `--watch`, it asks the server again every few seconds. If the server restarts, it keeps the types and tries again.
- `--check` fails if the server doesn't answer.
- A URL can contain a password or a key, as in `https://user:password@example.com/schema.json?key=123`. Errors and types never show those parts.
- Other URLs in a `$ref` don't get the password or the key. To send a token to those too, use your own [`read` function](options.md#refs-to-other-files).
- A `$ref` or a redirect to localhost or a private network [needs an option](options.md#refs-to-localhost).
- The input has to be one schema. You can't combine a URL with `--imports`, or with a directory as `--cwd`.

## Mistakes in a schema

`json2ts` shows the mistakes in all files at once, and writes nothing until you fix them.

```
error: "strng" is not a type. Did you mean "string"?

  schemas/person.json:4:22
  3 |   "properties": {
  4 |     "name": {"type": "strng"}
    |                      ^^^^^^^
```

## Options

Every [option](options.md) is also a flag, except `customName`, which needs a [config file](#config-file). To turn an option off, put `no-` before its name. For an option inside another one, use a dot. `npx json2ts --help` lists all flags.

```sh
npx json2ts -i foo.json -o foo.d.ts --unreachableDefinitions --no-additionalProperties
npx json2ts -i foo.json -o foo.d.ts --style.singleQuote --no-style.semi
npx json2ts -i foo.json -o foo.d.ts '--$refOptions.dereference.externalReferenceResolution=root'
```

If your project uses [Prettier](https://prettier.io), the output follows your [Prettier config](https://prettier.io/docs/configuration). The `--style` flags win over it.

## Keep types up to date

Generate the types before each build, or commit them and check them in CI.

For the first, `--watch` updates them while you work:

```json
// package.json
{
  "scripts": {
    "types": "json2ts -i schemas -o types",
    "types:watch": "npm run types -- --watch",
    "build": "npm run types && tsc"
  }
}
```

```
$ npm run types:watch
14:02:11 Compiled 100 schemas (366 ms). Watching for changes.
14:02:35 Updated types/person.d.ts (34 ms)
```

When you delete a schema, it deletes the types too. If you or a formatter change a generated file, `--watch` leaves it alone until its types change. Restart it when your Prettier config changes, or a URL in a `$ref`.

For the second, `--check` writes nothing, and fails if a file is missing or out of date:

```
$ npx json2ts -i schemas -o types --check
error: These types are out of date:

  types/address.d.ts (missing)
  types/person.d.ts

To update them, run the same without --check.
```

If the output is a directory, `--check` also fails if it finds types whose schema you deleted. It knows them by the comment at the top, so it can't find them if you change [`bannerComment`](options.md). Delete them yourself: only `--watch` does that for you.

If another command writes to the same directory, or to a folder in it, `--check` can take its types for leftovers. Have it write somewhere else, or list both in a [config file](#config-file).

## Check data while your program runs

`--validators` generates [functions that check data](validators.md).

You can also use [Ajv](https://ajv.js.org), a package that checks data against a schema. `--exportSchema=ajv` adds the schema to each generated file, ready for Ajv. For this schema:

```json
// schemas/person.json
{
  "title": "Person",
  "type": "object",
  "properties": {"name": {"type": "string", "minLength": 1}},
  "required": ["name"],
  "additionalProperties": false
}
```

run:

```sh
npx json2ts -i schemas/ -o types/ --exportSchema=ajv
```

the output is:

```ts
// types/person.ts
import type {JSONSchemaType} from "ajv";

export interface Person {
  name: string;
}

export const PersonSchema: JSONSchemaType<Person> = {
  title: "Person",
  type: "object",
  properties: {name: {type: "string", minLength: 1}},
  required: ["name"],
  additionalProperties: false
} as any;
```

Pass it to Ajv:

```ts
import {readFileSync} from 'node:fs'
import {Ajv} from 'ajv'
import {PersonSchema} from './types/person.ts' // for tsc: './types/person.js'

const isPerson = new Ajv().compile(PersonSchema)

const data: unknown = JSON.parse(readFileSync('ada.json', 'utf8'))
if (isPerson(data)) {
  console.log(data.name) // data is a Person here
} else {
  console.error(isPerson.errors)
}
```

- For another package than Ajv, pass `--exportSchema` alone, which leaves out Ajv's type.
- Your `tsconfig.json` needs [`strictNullChecks`](https://www.typescriptlang.org/tsconfig/#strictNullChecks), which `strict` turns on. If TypeScript still reports an error, write `compile<Person>(PersonSchema)`.

[The type and the check can differ](validators.md#where-the-type-and-the-check-can-differ), as with our own functions. Also, if you set `removeOptionalIfDefaultExists`, use `new Ajv({useDefaults: true})`, which fills in the defaults.

For [drafts](json-schema.md#newer-drafts) 2020-12 and 2019-09, import [another class](https://ajv.js.org/json-schema.html) from Ajv. To check a `format`, such as `date`, you also need [ajv-formats](https://github.com/ajv-validator/ajv-formats):

```ts
import {Ajv2020} from 'ajv/dist/2020.js' // for draft 2019-09: {Ajv2019} from 'ajv/dist/2019.js'
import addFormats from 'ajv-formats'

const ajv = new Ajv2020()
addFormats.default(ajv)
```

For draft 4, use [ajv-draft-04](https://github.com/ajv-validator/ajv-draft-04).

## Many schemas, one output

If the output is a file, all types go into it:

```sh
npx json2ts -i schemas/ -o types.d.ts
```

For these two schemas:

```json
// schemas/address.json
{
  "title": "Address",
  "type": "object",
  "properties": {"city": {"type": "string"}},
  "additionalProperties": false
}
// schemas/person.json
{
  "title": "Person",
  "type": "object",
  "properties": {"home": {"$ref": "address.json"}},
  "additionalProperties": false
}
```

the output is:

```ts
// types.d.ts
export interface Address {
  city?: string;
}
export interface Person {
  home?: Address;
}
```

- Different types with the same name also get the name of their file. A `Kind` in both `person.json` and `company.json` gives `PersonKind` and `CompanyKind`.
- You can't combine this with `--cwd`.
- For schemas in your code instead of files, use [`compileAll`](api.md), or `schemas` in a [config file](#config-file).

## Share types between files

If two schemas use the same type, both of their outputs contain it. With `--imports`, which is experimental, one imports it from the other. For the schemas above:

```sh
npx json2ts -i schemas/ -o types/ --imports
```

```ts
// types/address.d.ts
export interface Address {
  city?: string;
}
// types/person.d.ts
import type {Address} from "./address.js";

export interface Person {
  home?: Address;
}
```

- The output has to be a directory. You can't combine `--imports` with `--cwd`.
- With `--validators`, the files import `./address.js`, as `tsc` needs it. Bun and bundlers take that too, but Node.js can't run it without compiling. For Node.js, generate [one output](#many-schemas-one-output).
- Files import a schema's main type, its `definitions` and `$defs`, and other named types that the main type uses. They repeat anything else, and also types from URLs and from files that aren't in the input.

From code, use [`compileFiles`](api.md).
