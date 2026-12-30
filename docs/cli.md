# Command line

[Install](../README.md#installation) the package first: without it, `npx json2ts` downloads an unrelated package that has the same name.

```sh
# one file, JSON or YAML
npx json2ts -i foo.json -o foo.d.ts

# stdin (JSON or YAML) and stdout
cat foo.json | npx json2ts > foo.d.ts

# a directory, or a glob (quote it, so that your shell doesn't expand it)
npx json2ts -i schemas/ -o types/
npx json2ts -i 'schemas/**/*.json' -o types/

# many schemas, one output
npx json2ts -i schemas/ -o types.d.ts

# an OpenAPI document
npx json2ts -i openapi.yaml -o api.ts
```

It tells you what it wrote, and the names to import:

```
$ npx json2ts -i person.json -o person.d.ts
Wrote person.d.ts with Person and Address (95 ms)
```

To run it without installing, use `npx json-schema-to-typescript` in place of `npx json2ts`.

## Config file

To compile several things, or to set options in code, list them in a config file. `npx json2ts init` writes one:

```js
// json2ts.config.ts
import {defineConfig} from 'json-schema-to-typescript'

export default defineConfig([
  // a schema, a directory or a glob
  {input: 'schemas', output: 'src/types', additionalProperties: false},

  // or a function that returns a schema
  {
    input: async () => (await fetch('https://json.schemastore.org/prettierrc.json')).json(),
    output: 'src/prettier.d.ts',
  },
])
```

Then run `json2ts` without an input:

```sh
npx json2ts          # generate the types
npx json2ts --watch  # keep them up to date, also when you change the config
npx json2ts --check  # fail if they aren't, for CI
```

- An entry takes an `input`, an `output`, and any of the [options](options.md). With `imports: true`, the outputs of a directory [share types](#share-types-between-files). With a function, `name` names the type if the schema has no `title`. For a single entry, leave out the list.
- Paths are relative to the directory that you run it in. It only looks for the config there: `json2ts.config.ts`, `.mts`, `.js` or `.mjs`.
- Nothing is written if any entry has a mistake.
- [Node.js runs the config](https://nodejs.org/api/typescript.html), and the `.ts` and `.json` files that it imports. It can't run enums, or the `paths` of a `tsconfig.json`.
- The config is code, so don't run `json2ts` without an input in a directory that you don't trust.

### With Vite

The plugin generates what the config file lists before a build, and keeps it up to date while the dev server runs. Mistakes in a schema fail the build, and show up on the page as you develop.

```js
// vite.config.ts
import {defineConfig} from 'vite'
import {vitePlugin as json2ts} from 'json-schema-to-typescript'

export default defineConfig({plugins: [json2ts()]})
```

The config file has to be in Vite's `root`, or in the directory that you run Vite in.

### Without the config file

If you pass an input, or any other flag, the config isn't used. For a schema on standard input, pass a dash: `cat foo.json | npx json2ts - > foo.d.ts`.

## Mistakes in a schema

You get all of them at once, in every file, each with its place. Nothing is written until they are fixed.

```
error: "strng" is not a type. Did you mean "string"?

  schemas/person.json:4:22
  3 |   "properties": {
  4 |     "name": {"type": "strng"}
    |                      ^^^^^^^
```

In code, the message of the error that [`compileFromFile` and `compileFiles`](api.md) throw says the same.

## Options

Every [option](options.md) except `customName` is also a flag. (For `customName`, use a [config file](#config-file).) Prefix a boolean with `no-` to turn it off, and use dots for nested options. `json2ts --help` lists the flags.

```sh
npx json2ts -i foo.json -o foo.d.ts --unreachableDefinitions --no-additionalProperties
npx json2ts -i foo.json -o foo.d.ts --style.singleQuote --no-style.semi
npx json2ts -i foo.json -o foo.d.ts '--$refOptions.dereference.externalReferenceResolution=root'
```

If [Prettier](https://prettier.io) is installed in your project, the output follows the closest [Prettier config](https://prettier.io/docs/configuration). `--style.*` flags override it.

## Keep types up to date

Generate the types before each build, so that you don't have to commit them. While you work, `--watch` keeps running, and updates them whenever you save a schema.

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

- It also sees new and deleted schemas, and changes to files that a schema refers to with `$ref`. If you delete a schema, it deletes the types that it made for it.
- If a schema has a mistake, it prints the error, keeps the types that were there, and goes on.
- Restart it after you change your Prettier config. It doesn't check URLs for changes.

If you commit the types, let CI check them. With `--check`, `json2ts` writes nothing, and fails if a file is missing or out of date:

```
$ npx json2ts -i schemas -o types --check
error: These types are out of date:

  types/address.d.ts (missing)
  types/person.d.ts

To update them, run the same without --check.
```

It doesn't notice types that are left over from a schema you deleted. Delete those yourself. (`--watch` does it for you if it is running when you delete the schema.)

## Check data while your program runs

Types are gone when your program runs, so they can't tell whether a request or a file has the right shape. With `--validators`, which is experimental, `json2ts` [writes code that can](validators.md), and you need no other package.

Or use [Ajv](https://ajv.js.org), a separate package, with the same schema. With `--exportSchema=ajv`, each generated file has the schema too, next to its type:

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

```sh
npx json2ts -i schemas/ -o types/ --exportSchema=ajv
```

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

Ajv takes the type from it, so data that passes the check is a `Person`:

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

- The output is a `.ts` file, because a `.d.ts` file can't hold a value.
- Schemas that a `$ref` leads to in other files are included, so there is nothing to load.
- For another validator, or to use the schema in some other way, `--exportSchema` alone does the same without Ajv's type.
- It needs [`strictNullChecks`](https://www.typescriptlang.org/tsconfig/#strictNullChecks), which `strict` turns on. For the few types that Ajv can't infer, write `compile<Person>(PersonSchema)`.

Where the type and the check can differ:

- Say `"type": "object"` in the schema. Without it, `null` and strings pass the check too.
- Ajv doesn't convert data. If [`tsType`](json-schema.md) or [`formatTypes`](options.md) makes a date a `Date`, it is still a string.
- With `removeOptionalIfDefaultExists`, use `new Ajv({useDefaults: true})`, which fills in the defaults.

For draft 2020-12, Ajv has [another class](https://ajv.js.org/json-schema.html), and it needs [ajv-formats](https://github.com/ajv-validator/ajv-formats) to check a `format`, such as `date`. These imports work in ES modules, CommonJS and bundlers:

```ts
import {Ajv2020} from 'ajv/dist/2020.js' // for draft 2019-09: {Ajv2019} from 'ajv/dist/2019.js'
import addFormats from 'ajv-formats'

const ajv = new Ajv2020()
addFormats.default(ajv)
```

For draft 4, use [ajv-draft-04](https://github.com/ajv-validator/ajv-draft-04).

## Many schemas, one output

If the output is a `.ts` file, all of the types go into it. A type that several schemas use is there once:

```sh
npx json2ts -i schemas/ -o types.d.ts
```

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

```ts
// types.d.ts
export interface Address {
  city?: string;
}
export interface Person {
  home?: Address;
}
```

- Different types with the same name are named after their files: `PersonKind` and `CompanyKind` for the `Kind` in `person.json` and `company.json`.
- Without `-o`, the same is printed.
- It can't be combined with `--cwd`.

## Share types between files

With an output for each schema, a type that several of them use is declared again in each. With `--imports`, which is experimental, the outputs import it from one another. For the schemas above:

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

- `--imports` needs an output directory, and can't be combined with `--cwd`.
- A file's root type, its `definitions` and `$defs`, and other named types that its root type uses can be imported. Anything else is declared inline, as are types from URLs and from files that you don't compile with it.
- If two names clash, the import is renamed: `import type {Thing as OrderThing}`.

In code, use [`compileFiles`](api.md).
