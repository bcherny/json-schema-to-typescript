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

# an OpenAPI file, which describes a web API
npx json2ts -i openapi.yaml -o api.ts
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
  // a file, a directory or a pattern
  {input: 'schemas', output: 'src/types', additionalProperties: false},

  // or a function that returns a schema
  {
    input: async () => (await fetch('https://json.schemastore.org/prettierrc.json')).json(),
    output: 'src/prettier.d.ts',
  },
])
```

Then run `json2ts` without any paths:

```sh
npx json2ts          # generate the types
npx json2ts --watch  # generate them again when a schema or the config changes
npx json2ts --check  # fail if they don't match the schemas, for CI
```

- Each entry has an `input`, an `output`, and any [options](options.md). For a single entry, you don't need the list.
- `imports: true` lets the files of a directory [share types](#share-types-between-files). For an `input` that is a function, `name` is the type's name if the schema has no `title`.
- Run `json2ts` in the directory of the config. Paths start there too. The file can be `json2ts.config.ts`, `.mts`, `.js` or `.mjs`.
- If one entry has a mistake, `json2ts` writes nothing.
- [Node.js runs the config](https://nodejs.org/api/typescript.html) without compiling it, so TypeScript enums and the `paths` in your `tsconfig.json` don't work in it. It can import `.ts` and `.json` files.
- The config is code. Don't run `json2ts` without an input in a directory that you don't trust.

### With Vite

The Vite plugin generates the types in your config file before each build, and when a schema changes during development. A mistake in a schema fails the build, and shows in the browser during development.

```js
// vite.config.ts
import {defineConfig} from 'vite'
import {vitePlugin as json2ts} from 'json-schema-to-typescript'

export default defineConfig({plugins: [json2ts()]})
```

Put the config file in Vite's `root`, or in the directory where you run Vite.

### Without the config file

If you pass an input or any other flag, `json2ts` ignores the config file. To read standard input instead of using the config, pass a dash: `cat foo.json | npx json2ts - > foo.d.ts`.

## Mistakes in a schema

`json2ts` shows the mistakes in all files at once, and writes nothing until you fix them.

```
error: "strng" is not a type. Did you mean "string"?

  schemas/person.json:4:22
  3 |   "properties": {
  4 |     "name": {"type": "strng"}
    |                      ^^^^^^^
```

From code, [`compileFromFile` and `compileFiles`](api.md) throw an error with the same message.

## Options

Every [option](options.md) is also a flag, except `customName`, which needs a [config file](#config-file). To turn an option off, put `no-` before its name. For an option inside another one, use a dot. `npx json2ts --help` lists all flags.

```sh
npx json2ts -i foo.json -o foo.d.ts --unreachableDefinitions --no-additionalProperties
npx json2ts -i foo.json -o foo.d.ts --style.singleQuote --no-style.semi
npx json2ts -i foo.json -o foo.d.ts '--$refOptions.dereference.externalReferenceResolution=root'
```

If your project uses [Prettier](https://prettier.io), the output follows your [Prettier config](https://prettier.io/docs/configuration). The `--style` flags win over it.

## Keep types up to date

You can generate the types before each build, and not commit them. While you work, `--watch` updates them when you save a schema.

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

- It also notices new and deleted schemas, and changes in files that a schema refers to. When you delete a schema, it deletes its types.
- If a schema has a mistake, it shows the error and keeps the old types.
- Restart it when your Prettier config or a schema at a URL changes.

Or commit the types, and run `--check` in CI. It writes nothing, and fails if a file is missing or out of date:

```
$ npx json2ts -i schemas -o types --check
error: These types are out of date:

  types/address.d.ts (missing)
  types/person.d.ts

To update them, run the same without --check.
```

If you delete a schema, delete its types too. `--check` doesn't notice them.

## Check data while your program runs

TypeScript doesn't check the data that your program reads from a file or an API. To check it, use one of these:

- `--validators` generates [functions that check data](validators.md). You need no other package. Experimental.
- [Ajv](https://ajv.js.org) is a package that checks data against a schema. `--exportSchema=ajv` adds the schema to each generated file, ready for Ajv.

For example, with Ajv and this schema:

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

The output has the type and the schema:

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

Pass the schema to Ajv. Data that passes the check is then a `Person`:

```ts
import {readFileSync} from 'node:fs'
import {Ajv} from 'ajv'
import {PersonSchema} from './types/person.js'

const isPerson = new Ajv().compile(PersonSchema)

const data: unknown = JSON.parse(readFileSync('ada.json', 'utf8'))
if (isPerson(data)) {
  console.log(data.name) // data is a Person here
} else {
  console.error(isPerson.errors)
}
```

- The output is a `.ts` file, because a `.d.ts` file can only contain types.
- It includes the schemas in other files that yours refers to.
- For another package than Ajv, pass `--exportSchema` alone, which leaves out Ajv's type.
- Your `tsconfig.json` needs [`strictNullChecks`](https://www.typescriptlang.org/tsconfig/#strictNullChecks), which `strict` turns on. If TypeScript doesn't recognize the type, write `compile<Person>(PersonSchema)`.

In three cases, data can pass the check and still not match the type:

- The schema has no `"type": "object"`. Add it, or `null` and strings pass too.
- [`tsType`](json-schema.md#choose-the-type-yourself) or [`formatTypes`](options.md) makes a date a `Date`. Ajv doesn't convert data, so it is still a string.
- You use `removeOptionalIfDefaultExists`. Then use `new Ajv({useDefaults: true})`, which fills in the defaults.

JSON Schema calls its versions drafts. For draft 2020-12 and 2019-09, import [another class](https://ajv.js.org/json-schema.html) from Ajv. To check a `format`, such as `date`, you also need [ajv-formats](https://github.com/ajv-validator/ajv-formats):

```ts
import {Ajv2020} from 'ajv/dist/2020.js' // for draft 2019-09: {Ajv2019} from 'ajv/dist/2019.js'
import addFormats from 'ajv-formats'

const ajv = new Ajv2020()
addFormats.default(ajv)
```

For draft 4, use [ajv-draft-04](https://github.com/ajv-validator/ajv-draft-04).

## Many schemas, one output

If the output is a file, all types go into it. `json2ts` writes a type once, even if several schemas use it:

```sh
npx json2ts -i schemas/ -o types.d.ts
```

For these two schemas, where a person has an address:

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
- Without `-o`, `json2ts` prints the output.
- You can't combine this with `--cwd`.

## Share types between files

If each schema has its own output, and two of them use the same type, both files contain that type. With `--imports`, which is experimental, one file imports it from the other. For the schemas above:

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
- Files import a schema's main type, its `definitions` and `$defs`, and other named types that the main type uses. They repeat anything else, and also types from URLs and from files that aren't in the input.
- If two names clash, the import gets another one: `import type {Thing as OrderThing}`.

From code, use [`compileFiles`](api.md).
