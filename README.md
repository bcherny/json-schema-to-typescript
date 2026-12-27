# json-schema-to-typescript [![Build Status][build]](https://github.com/bcherny/json-schema-to-typescript/actions?query=branch%3Amaster+workflow%3ACI) [![npm]](https://www.npmjs.com/package/json-schema-to-typescript) [![mit]](https://opensource.org/licenses/MIT) ![node]

[build]: https://img.shields.io/github/actions/workflow/status/bcherny/json-schema-to-typescript/ci.yml?style=flat-square
[npm]: https://img.shields.io/npm/v/json-schema-to-typescript.svg?style=flat-square
[mit]: https://img.shields.io/npm/l/json-schema-to-typescript.svg?style=flat-square
[node]: https://img.shields.io/badge/Node.js-22.19+-417e37?style=flat-square

> Turn [JSON Schema](https://json-schema.org) into TypeScript types, from the command line or from code.

## Example

Try it in the [live demo](https://borischerny.com/json-schema-to-typescript-browser/).

Input:

```json
{
  "title": "Example Schema",
  "type": "object",
  "properties": {
    "firstName": {
      "type": "string"
    },
    "lastName": {
      "type": "string"
    },
    "age": {
      "description": "Age in years",
      "type": "integer",
      "minimum": 0
    },
    "hairColor": {
      "enum": ["black", "brown", "blue"],
      "type": "string"
    }
  },
  "additionalProperties": false,
  "required": ["firstName", "lastName"]
}
```

Output:

```ts
export interface ExampleSchema {
  firstName: string;
  lastName: string;
  /**
   * Age in years
   */
  age?: number;
  hairColor?: "black" | "brown" | "blue";
}
```

## Installation

```sh
npm install json-schema-to-typescript
```

Requires Node.js 22.19 or later. On Node.js 16–20, use version 16: `npm install json-schema-to-typescript@16`.

## Usage

### CLI

[Install](#installation) the package first: without it, `npx json2ts` downloads an unrelated package that has the same name.

```sh
# one file
npx json2ts -i foo.json -o foo.d.ts

# YAML works too
npx json2ts -i foo.yaml -o foo.d.ts

# stdin and stdout
cat foo.json | npx json2ts > foo.d.ts

# a directory, or a glob (quote it, so that your shell doesn't expand it)
npx json2ts -i schemas/ -o types/
npx json2ts -i 'schemas/**/*.json' -o types/
```

To run it without installing, use `npx --package=json-schema-to-typescript json2ts`. If you installed it globally (`npm install -g`), run plain `json2ts`.

Every [option](#options) except `customName` is also a flag. Prefix a boolean with `no-` to turn it off, and use dots for nested options:

```sh
npx json2ts -i foo.json -o foo.d.ts --unreachableDefinitions --no-additionalProperties
npx json2ts -i foo.json -o foo.d.ts --style.singleQuote --no-style.semi
npx json2ts -i foo.json -o foo.d.ts '--$refOptions.dereference.externalReferenceResolution=root'
```

If [Prettier](https://prettier.io) is installed in your project, the CLI follows the [Prettier config](https://prettier.io/docs/configuration) closest to the output file. `--style.*` flags override it. `json2ts --help` lists the flags.

#### Compiling a directory of schemas that reference each other (experimental)

By default each file is compiled on its own, so a type that several files share is declared again in each output. With `--imports`, the outputs import it from one another instead:

```sh
npx json2ts -i schemas/ -o types/ --imports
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

- **What can be imported:** a file's root type, everything under its `definitions` or `$defs`, and any other named type its root type uses. Anything else is declared inline, as are types from URLs and from files outside the set.
- **Unused definitions** are always declared, because another file may import them.
- **Names** stay what they would be without `--imports`. If two clash, the import is renamed: `import type {Thing as OrderThing}` for the `Thing` of `order.json`.
- **Cycles** between files are fine.
- **`$ref`s** resolve from the file they are in, so `--imports` can't be combined with `--cwd`. It also needs an output directory.

In code, use [`compileFiles`](#api).

### API

```js
import {writeFileSync} from 'node:fs'
import {compile, compileFiles, compileFromFile} from 'json-schema-to-typescript'

// compile a file
writeFileSync('foo.d.ts', await compileFromFile('foo.json'))

// compile an object; the name is used if the schema has no `title` or `$id`
const schema = {type: 'object', properties: {age: {type: 'integer'}}}
const ts = await compile(schema, 'Person', {additionalProperties: false})

// compile several files that import from each other, like --imports
const [address, person] = await compileFiles([
  {filename: 'schemas/address.json', outputPath: 'types/address.d.ts'},
  {filename: 'schemas/person.json', outputPath: 'types/person.d.ts'},
])
```

Each function takes [options](#options) as its last argument and resolves to TypeScript source: a string, or for `compileFiles` one string per file, in order. None of them writes files. `compileFiles` only uses `outputPath` to work out import paths: `.ts` and `.d.ts` are imported as `.js`, `.mts` as `.mjs`, and `.cts` as `.cjs`.

For complete programs, see the [Node.js example](example) and the [live demo's source](https://github.com/bcherny/json-schema-to-typescript-browser), which runs the library in the browser.

### Import a schema, with no generated files (experimental)

With [TypeScript 7.1](https://devblogs.microsoft.com/typescript/announcing-typescript-7-1/) or later, you can import types from a schema itself. There is nothing to run or commit, and the types follow the schema as you edit it.

```jsonc
// tsconfig.json
{
  "contentMappers": [{"package": "json-schema-to-typescript"}]
}
```

```ts
import type {Config} from './config.jsonschema'
```

```sh
npx tsc --runExternalCode
```

- **The file has to end in `.jsonschema`.** TypeScript doesn't allow this for `.json`. For a schema that has to keep its name, add a file that points to it, or to several:

  ```json
  // schemas.jsonschema
  {
    "$defs": {
      "Config": {"$ref": "./config.json"},
      "Address": {"$ref": "./address.yaml"}
    }
  }
  ```

  The types have these names, unless the schema has a `title`: then that is the name.

- **`--runExternalCode`** is how TypeScript asks whether [content mappers](https://www.typescriptlang.org/docs/handbook/content-mappers/implementation.html), such as this one, may run. VS Code asks whether you trust the folder.
- **Use `import type`,** which bundlers remove. The import has no value at runtime.
- **[Options](#options)** go next to `package`, as in `"options": {"additionalProperties": false}`. Not available: `customName` and `cwd`. `unreachableDefinitions` is on by default.
- **`$ref`s to URLs** are an error, so that opening a project downloads nothing. To allow them, set `"options": {"$refOptions": {"resolve": {"http": true}}}`.
- **Files that a schema refers to** are followed only for schemas in the folder of `tsconfig.json` or below. Elsewhere they are an error, and you add a file that points to the schema, as above. After you add a schema that refers to other files, restart `tsc --watch` or the TypeScript server in your editor.
- **Tools that use an older TypeScript,** such as typescript-eslint, can't find the import. For those, [generate files](#cli).

## Options

All options are optional.

| key | type | default | description |
|-|-|-|-|
| additionalProperties | boolean | `true` | Value of `additionalProperties` for schemas that don't set it. When `true`, objects get an index signature: `[k: string]: unknown` |
| bannerComment | string | `"/* eslint-disable */\n/**\n * This file was automatically generated by json-schema-to-typescript.\n * DO NOT MODIFY IT BY HAND. Instead, modify the source JSONSchema file,\n * and run json-schema-to-typescript to regenerate this file.\n */"` | Comment at the top of each generated file |
| customName | `(schema, keyNameFromDefinition) => string \| undefined` | `undefined` | Returns the type name for a schema, or `undefined` to use the default. `keyNameFromDefinition` is the schema's key under `definitions`, but it can be `undefined` even when there is one, so fall back to `schema.$id` or `schema.title`. For a TypeScript enum outside `definitions`, it is the property name |
| cwd | string | `process.cwd()`, or the input file's directory | Directory that relative [`$ref`](https://json-schema.org/understanding-json-schema/structuring)s resolve from. For `compileFiles`: the directory that `filename` and `outputPath` are relative to |
| declarationStyle | `'interface' \| 'type'` | `'interface'` | Declare objects as `interface B extends A {…}` or as `type B = A & {…}` |
| declareExternallyReferenced | boolean | `true` | Declare every type the schema uses. With `false`, types from other files are left out, and you provide them, for example by importing them in `bannerComment`. Compile those files with `unreachableDefinitions: true`, so that their output has every type |
| enableConstEnums | boolean | `true` | Declare enums as [`const enum`](https://www.typescriptlang.org/docs/handbook/enums.html#const-enums) |
| formatTypes | `Record<string, string>` | `{}` | TypeScript type to use for each string [`format`](https://json-schema.org/understanding-json-schema/reference/string#format). With `{'date-time': 'Date'}` (CLI: `--formatTypes.date-time=Date`), a `date-time` string becomes `Date`. Formats you don't list stay `string`; `tsType`, `enum` and `const` win over this option. Import your own types with `bannerComment` |
| ignoreMinAndMaxItems | boolean | `false` | Ignore `minItems` and `maxItems`, so that arrays with bounds don't become tuples. A schema that is already a tuple (`items: [A, B]`) keeps its `minItems` |
| inferStringEnumKeysFromValues | boolean | `false` | Turn string `enum`s into TypeScript enums whose keys are their values, instead of unions |
| maxItems | number | `20` | Most tuples to list in a union like `[T] \| [T, T] \| …` for an array with `maxItems`. If it would take more, `maxItems` is ignored. Raise it for precision, lower it for speed, or use `-1` to always ignore `maxItems` |
| readonly | boolean | `false` | Make every property, index signature, array and tuple `readonly` |
| readonlyKeyword | boolean | `false` | Make properties, arrays and tuples `readonly` where the schema says [`readOnly: true`](https://json-schema.org/draft-07/json-schema-validation#rfc.section.10.3) |
| removeOptionalIfDefaultExists | boolean | `false` | Make properties that have a `default` required |
| strictIndexSignatures | boolean | `false` | Add `\| undefined` to index signatures |
| style | object | `{bracketSpacing: false, printWidth: 120, semi: true, singleQuote: false, tabWidth: 2, trailingComma: 'none', useTabs: false}` | How to lay out the output. These [Prettier options](https://prettier.io/docs/options) work as they do there, and so do `endOfLine`, `objectWrap` and `quoteProps`. Others have no effect |
| undefinedOptionalProperties | boolean | `false` | Add `\| undefined` to optional properties, for projects that use [`exactOptionalPropertyTypes`](https://www.typescriptlang.org/tsconfig#exactOptionalPropertyTypes) |
| unknownAny | boolean | `true` | Use `unknown` instead of `any` where possible |
| unreachableDefinitions | boolean | `false` | Also declare `definitions` and `$defs` that nothing references |
| $refOptions | object | `{}` | How to read the files and URLs that `$ref`s lead to. See [`$ref`s to other files](#refs-to-other-files) |

## Features

| JSON Schema | TypeScript |
|-|-|
| `type: "object"` | `interface`. See [Type names](#type-names) |
| `type: "string"`, `"number"`, `"integer"`, `"boolean"`, `"null"` | `string`, `number`, `number`, `boolean`, `null` |
| `type: ["string", "null"]` | `string \| null` |
| `enum: ["a", 1]`, `const: "a"` | `"a" \| 1`, `"a"` (or a TypeScript `enum`, see [`tsEnumNames`](#custom-schema-properties)) |
| `required` | a property without `?` |
| `additionalProperties` | an index signature: `[k: string]: T` |
| `patternProperties` | an index signature for the keys that match: ``[k: `x-${string}`]: T`` for `^x-`. For patterns that TypeScript can't express, such as `^[a-z]+$`, it allows more keys, and a comment has the pattern |
| `items: {…}` | `T[]` |
| `not: {required: ["a", "b"]}` | a union: `{a?: never} \| {b?: never}` |
| `not: {}` | `never` |
| `minItems`, `maxItems` | tuples: `[T] \| [T, T]` |
| `items: [A, B]` or `prefixItems: [A, B]` | tuples: `[] \| [A] \| [A, B, ...unknown[]]`. To allow no more items, add `additionalItems: false` (next to `prefixItems`: `items: false`) |
| `allOf` | `A & B` |
| `anyOf`, `oneOf` | `A \| B` |
| `$ref` | the referenced type, from the same file, another file or a URL |
| [`extends`](https://github.com/json-schema/json-schema/wiki/Extends/014e3cd8692250baad70c361dd81f6119ad0f696) (draft 3) | `interface B extends A` |
| `description`, `deprecated` | JSDoc comment, `@deprecated` |

## Type names

A type is named after its schema's `title`, else its `$id`, else its key in `definitions` or `$defs`. The root type can also take the file's name. To choose names yourself, use [`customName`](#options).

- **Same title, same type:** schemas that are identical share one type.
- **Same title, different types:** each is named after the place it is in, not numbered, so that adding one doesn't change what the others are called. A definition keeps its name.

  ```json
  {
    "title": "Config",
    "properties": {
      "home": {"title": "Address", "properties": {"street": {"type": "string"}}},
      "server": {"title": "Address", "properties": {"host": {"type": "string"}}}
    }
  }
  ```

  ```ts
  export interface Config {
    home?: HomeAddress
    server?: ServerAddress
  }
  ```

- **A title on a plain type** such as `string`, `string | null` or `number[]` is a comment. To get a named type, put the schema in `definitions`.

## Custom schema properties

Two extra keywords in your schema control the output.

**`tsType`** replaces the generated type with your own:

```json
{"type": "string", "tsType": "Date"}
```

**`tsEnumNames`** turns an `enum` into a TypeScript enum with these names:

```json
{"title": "Level", "enum": [1, 2], "tsEnumNames": ["Low", "High"]}
```

```ts
export const enum Level {
  Low = 1,
  High = 2
}
```

Give one distinct name per value. A name that looks like a number gets a leading underscore (`_1`). If the `enum` holds anything besides strings and numbers, it becomes a union and the names are not used.

## Not expressible in TypeScript

These keywords are ignored, because a TypeScript type can't check them:

- Numbers: `minimum`, `maximum`, `multipleOf`, `divisibleBy`
- Strings: `pattern`, `minLength`, `maxLength`, and `format` (but see the `formatTypes` [option](#options))
- Arrays: `uniqueItems`
- Objects: `maxProperties`, `dependencies` that are schemas, and `minProperties` (unless it makes every property required)
- `disallow`, and `not`, unless it forbids properties (`not: {required: ["a"]}`), a type that `type` lists, or a value of the `enum`
- The "exactly one" part of `oneOf`, which is treated like `anyOf`

## `$ref`s to other files

A `$ref` can lead to a JSON or YAML file or to a URL, and is relative to the file it is in. `$refOptions` changes how these are read:

```js
await compileFromFile('order.json', {
  $refOptions: {
    resolve: {
      http: {timeout: 5000}, // or `false`, to refuse URLs
      // your own, for {"$ref": "db://address"}
      db: {order: 1, canRead: /^db:/, read: ({url}) => loadSchema(url)},
    },
  },
})
```

| Key | Description |
|-|-|
| resolve.external | `false` refuses all `$ref`s to other files and URLs |
| resolve.file, resolve.http | `false` refuses files or URLs. `http` also takes `headers` (sent to every site that a `$ref` or the `$id` around it names, so a token belongs in a resolver of your own), `timeout` (60,000 ms), `redirects` (5), `maxContentLength` (50 MB) and [`safeUrlResolver`](#why-is-my-localhost-ref-refused) |
| resolve.&lt;name> | Your own way to read files. `canRead` is a function, a pattern for the URL, or a list of extensions (`['.ini']`). `read` returns text, bytes or an object, or a promise, and `undefined` if there is no such file. The lowest `order` goes first (`file` has 100, `http` 200), and the next one if it throws |
| parse.&lt;name> | Your own way to parse files, with `canParse` and `parse({url, extension, data})`. `json` has the order 100, `yaml` 200, `text` 300 |
| dereference.circular | `false` refuses schemas that refer back to themselves |
| dereference.externalReferenceResolution | `'root'` makes `$ref`s to files relative to the working directory |
| dereference.maxDepth | How deep schemas can nest (500) |

## JSON Schema draft support

Draft 4 is the baseline: the sections above cover its keywords. This table covers what later drafts added. All of it works whatever your `$schema` says.

"Ignored" keywords could affect the type but don't yet. "Not expressible" ones have no TypeScript equivalent.

| Keyword | Status | Note | Tracking |
|-|-|-|-|
| **draft 6** | | | |
| `const` | supported | literal types, including object literals | |
| boolean schemas (`true` / `false`) | supported | as a property, `items`, `additionalProperties`, inside `allOf` / `anyOf`, as a `$ref` target, and as the whole document (`export type File = unknown` / `never`, named after the file) | [#725](https://github.com/bcherny/json-schema-to-typescript/issues/725), [#496](https://github.com/bcherny/json-schema-to-typescript/issues/496) |
| `$id` | supported | for naming, and as the address that `$ref`s are relative to and can lead to. `$id: "#name"` works as `$anchor: "name"`. A relative `$ref` that no `$id` matches is a file next to the one it is in, or, if there is no such file and the `$id` is an HTTP URL, a download from there. A schema that has that URL as its `$id`, in the same document or a file that is compiled with it, is used instead | |
| `examples` | ignored | not copied into the JSDoc comment | [#237](https://github.com/bcherny/json-schema-to-typescript/issues/237) |
| `propertyNames` | partial | the names in an `enum` or `const` become optional properties, and there are no others. `pattern` and the rest are ignored | [#337](https://github.com/bcherny/json-schema-to-typescript/issues/337) |
| `contains`, numeric `exclusiveMinimum` / `exclusiveMaximum` | not expressible | | |
| **draft 7** | | | |
| `if` / `then` / `else` | ignored | properties and `required` inside the branches contribute nothing | [#426](https://github.com/bcherny/json-schema-to-typescript/issues/426) |
| `readOnly` | supported | with the `readonlyKeyword` option, as a `readonly` modifier; ignored by default | [#131](https://github.com/bcherny/json-schema-to-typescript/issues/131) |
| `writeOnly`, `$comment`, `contentMediaType`, `contentEncoding`, new `format`s | not expressible | formats are plain `string` unless mapped with the `formatTypes` option | |
| **2019-09** | | | |
| `$defs` | supported | same as `definitions`, also in one schema | |
| `$anchor` | supported | `$ref: "#name"` and `$ref: "file.json#name"` lead to it | |
| `$ref` with sibling keywords | supported | annotations such as `description` stay on the property. Keywords that extend the target (`properties`, `patternProperties`, `required`, `items`, `prefixItems`, `allOf`, `anyOf`, `oneOf`) are intersected with it: `Foo & {…}`. Keywords that adjust it (`type`, `enum`, `const`, `additionalProperties`, `minItems`, `maxItems`, `format`, `tsType`) are merged into a copy, which may be declared as a second type, named after its property | [#613](https://github.com/bcherny/json-schema-to-typescript/issues/613) |
| `$recursiveRef` / `$recursiveAnchor` | partial | as `$dynamicRef` | |
| `unevaluatedProperties` | partial | like `additionalProperties` for the schema's own `properties`. An `allOf` / `anyOf` / `oneOf` member that is itself an open object stays open, and so does an object whose keys may also come from `dependentSchemas`, `if` / `then` / `else` or a `$ref` with siblings | |
| `unevaluatedItems` | partial | like `additionalItems` for a tuple. One stays open if `contains`, `if`, or an `allOf` / `anyOf` / `oneOf` / `$ref` beside it can say more about its items | |
| `dependentSchemas` | ignored | | |
| `dependentRequired` | supported | as a union: `{card?: never} \| {address: string}` if a `card` needs an `address`. More than five in one schema are ignored, as are those that need an undeclared property next to a `type` with more than `object`. Draft 4's `dependencies` work the same way if they are lists | [#169](https://github.com/bcherny/json-schema-to-typescript/issues/169) |
| `minContains` / `maxContains`, `contentSchema` | not expressible | | |
| `deprecated` | supported | `@deprecated` in the JSDoc comment | |
| `$vocabulary` | ignored | | |
| **2020-12** | | | |
| `prefixItems` | supported | a tuple: `[] \| [A] \| [A, B, ...unknown[]]`; `items: false` closes it, `items: {…}` types the rest | [#543](https://github.com/bcherny/json-schema-to-typescript/issues/543) |
| `$dynamicRef` / `$dynamicAnchor` | partial | leads to the anchor in the schema that you compile, if it has one, or else to the only one there is. `unknown` if several would do | |

## FAQ

### JSON-Schema-to-TypeScript is slow, or runs out of memory, on my giant file. What can I do?

Arrays with `maxItems` can make a lot of output: one with `maxItems: 20` becomes a union of 21 tuples. Lower [`maxItems`](#options), or set `ignoreMinAndMaxItems`. If memory is the problem, give Node.js more:

```sh
NODE_OPTIONS=--max-old-space-size=8192 npx json2ts -i foo.json -o foo.d.ts --maxItems 5
```

### Why is my localhost `$ref` refused?

For security, HTTP `$ref`s to localhost, private networks and internal hosts or ports (such as `*.internal` or `:8080`) fail with `… is in a private network`. If you trust your schemas, allow them:

```js
await compileFromFile('foo.json', {
  $refOptions: {resolve: {http: {safeUrlResolver: false}}},
})
```

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) to set up the repo and run the tests, and [ARCHITECTURE.md](ARCHITECTURE.md) for how the compiler works.

## Further Reading

- [Understanding JSON Schema](https://json-schema.org/understanding-json-schema), a friendly guide
- [JSON Schema specification](https://json-schema.org/specification), and [draft 4](https://json-schema.org/draft-04/draft-zyp-json-schema-04)
- What changed in [draft 6](https://json-schema.org/draft-06/json-schema-release-notes), [draft 7](https://json-schema.org/draft-07/json-schema-release-notes), [2019-09](https://json-schema.org/draft/2019-09/release-notes) and [2020-12](https://json-schema.org/draft/2020-12/release-notes)
- [JSON Schema test suite](https://github.com/json-schema-org/JSON-Schema-Test-Suite)
- [TypeScript handbook](https://www.typescriptlang.org/docs/handbook/)

## Who uses JSON-Schema-to-TypeScript?

- [Alibaba](https://github.com/alibaba/lowcode-engine)
- [Amazon](https://github.com/aws/aws-toolkit-vscode), [AWSLabs](https://github.com/awslabs/cdk8s)
- [Expo](https://github.com/expo/expo)
- [FormatJS](https://github.com/formatjs/formatjs)
- [Microsoft](https://github.com/microsoft/mixed-reality-extension-sdk)
- [Mozilla](https://github.com/mdn/browser-compat-data)
- [Nx](https://github.com/nrwl/nx)
- [RStudio](https://github.com/rstudio/rstudio)
- [Sourcegraph](https://github.com/sourcegraph/sourcegraph)
- [Stryker](https://github.com/stryker-mutator/stryker)
- [Webpack](https://github.com/webpack/webpack)
- [See more](https://github.com/bcherny/json-schema-to-typescript/network/dependents?package_id=UGFja2FnZS0xNjUxOTM5Mg%3D%3D)
