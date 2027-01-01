# Changelog

What changed in each version of [json-schema-to-typescript](README.md), newest first. Before you upgrade to a new major version, such as 16 to 17, read its section: your generated types may change.

This lists the changes that matter to users. For everything, see the [commit log](https://github.com/bcherny/json-schema-to-typescript/commits).

## 19.0.0-rc.1

A release candidate: 19.0.0 for you to try before it is final. Please [report](https://github.com/bcherny/json-schema-to-typescript/issues) what doesn't work. A plain `npm install` still gets version 18.

```sh
npm install json-schema-to-typescript@19.0.0-rc.1
```

This version also has [`compileAll`](https://github.com/bcherny/json-schema-to-typescript/blob/v19.0.0-rc.1/docs/api.md), which compiles many schemas from your code into one output.

**Coming from version 18?** Most of your types stay the same: this version changes three defaults and reads one more keyword. The [upgrade guide](https://github.com/bcherny/json-schema-to-typescript/blob/v19.0.0-rc.1/docs/upgrading.md#from-version-18) shows how to get the old output for each, and lists the type errors you may see. It also helps if you come from an older version.

- **You get a type for each of the `definitions` and `$defs`,** also for those that nothing in the schema uses. Before, you had to pass `--unreachableDefinitions`. To leave them out, pass `--no-unreachableDefinitions`.

  ```ts
  // {"properties": {"name": {"type": "string"}}, "$defs": {"Color": {"enum": ["red", "blue"]}}}
  export type Color = "red" | "blue" // new
  export interface Person {
    name?: string
  }
  ```

  If such a definition has a mistake, `json2ts` prints a warning and leaves it out. With `--unreachableDefinitions`, it's still an error.

- **For an [OpenAPI](https://github.com/bcherny/json-schema-to-typescript/blob/v19.0.0-rc.1/docs/openapi.md) file, objects are a `type` and not an `interface`.** TypeScript lets you pass a `type` where your code expects a `Record<string, unknown>`, but not an `interface`. For interfaces, pass `--declarationStyle interface`.
- **`dependentSchemas` is part of the type,** and so are `dependencies` that are schemas ([#1013](https://github.com/bcherny/json-schema-to-typescript/pull/1013) by @Bres777, for [#169](https://github.com/bcherny/json-schema-to-typescript/issues/169)). See the [specification](https://json-schema.org/draft/2020-12/json-schema-core#section-10.2.2.4).

  ```ts
  // {"properties": {"card": {"type": "string"}}, "dependentSchemas": {"card": {"required": ["address"]}}}
  {card?: string}                                   // before
  {card: string; address: unknown} | {card?: never} // after
  ```

  An `interface` can become a union this way. Then write `type Mine = Payment & {…}` instead of `interface Mine extends Payment {…}`.

- **With `additionalProperties: false`, an object with an empty `properties` allows any property.** `{"type": "object", "properties": {}}` now has the same type as `{"type": "object"}`, because they [mean the same](https://json-schema.org/draft/2020-12/json-schema-core#section-10.3.2.1). For an object without properties, add `"additionalProperties": false` to the schema.
- **A `tsType` that isn't a string gets a clear error.** Before, `json2ts` failed with `text.replace is not a function`.

## Unreleased

- **Compile many schemas from your code into one output, with `compileAll`.** Use it for schemas that your program has in memory, such as the tools of an MCP server. Types that several schemas share come out once, and a `$ref` can lead to another schema by its name ([#1060](https://github.com/bcherny/json-schema-to-typescript/pull/1060)):

  ```js
  import {compileAll} from 'json-schema-to-typescript'

  const types = await compileAll({
    Person: {type: 'object', properties: {home: {$ref: 'Address'}}},
    Address: {type: 'object', properties: {city: {type: 'string'}}},
  })
  ```

  In a [config file](https://github.com/bcherny/json-schema-to-typescript/blob/master/docs/cli.md#config-file), write `schemas: {Person: …, Address: …}` instead of `input`.

- **OpenAPI: a `discriminator` whose property is an object no longer gives an impossible type.** 18.5.0 fixed this for some of them. If the property got its type through `allOf` or `oneOf`, a schema that inherited it still had a type like `Brand & "Car"`. It now has the type `Brand`, and is required there, as OpenAPI says ([#1063](https://github.com/bcherny/json-schema-to-typescript/pull/1063)).
- **If your Node.js is too old for a config file, the error names the version you need.** On Node.js 20, it used to say `Unknown file extension ".ts"` ([#1063](https://github.com/bcherny/json-schema-to-typescript/pull/1063)).
- **`--watch` leaves types that you or a formatter changed alone if you save a schema without changing it.** It used to write them again. On macOS, this could also happen just after a change to another schema. Once any schema changes, it still brings all types up to date ([#1064](https://github.com/bcherny/json-schema-to-typescript/pull/1064)).

## 18.5.0

**Coming from version 17 or older?** Your generated types will change. The [upgrade guide](https://github.com/bcherny/json-schema-to-typescript/blob/master/docs/upgrading.md) lists the type errors you may see, and how to fix each. You need Node.js 22.19. Does this pull request fail because generated files changed? [Generate them again](https://github.com/bcherny/json-schema-to-typescript/blob/master/docs/upgrading.md#if-a-bots-pull-request-fails) on its branch.

Coming from an earlier version 18? This version corrects some types, mostly for [OpenAPI files](https://github.com/bcherny/json-schema-to-typescript/blob/master/docs/openapi.md). If you use the option `ignoreMinAndMaxItems`, some lists change too. You may see one of these errors:

- `Type 'unknown' is not assignable to type 'string'`: the schema doesn't say what is in that object. Check the value before you use it, or add the properties to the schema.
- `This comparison appears to be unintentional`, or a value is `not assignable`: in an Azure API, your code uses a name that the API never sends, such as `'ApplicationEvent'`. Use the one from the new type.
- `Source has 3 element(s) but target allows only 2`: your code puts more items in a list than the schema allows. Remove them.

**OpenAPI**

- **An object with an empty list of properties now accepts any property.** Many tools write `"properties": {}` for an object that they know nothing about. The type used to reject everything in it ([#1057](https://github.com/bcherny/json-schema-to-typescript/pull/1057)):

  ```ts
  // {"type": "object", "properties": {}}
  {[k: string]: never}   // before
  {[k: string]: unknown} // after
  ```

- **Types and validators for Azure's APIs have the right `discriminator` values.** Azure's files name them in `x-ms-discriminator-value`, which `json2ts` now reads ([#1057](https://github.com/bcherny/json-schema-to-typescript/pull/1057)).
- **A `discriminator` whose property has another type than a string, such as `"type": "array"`, no longer gives an impossible type.** If a schema inherited that property, its type was something like `Brand[] & "Car"` ([#1057](https://github.com/bcherny/json-schema-to-typescript/pull/1057)).
- **Strings with suggested values work with [openapi-fetch](https://openapi-ts.dev/openapi-fetch/).** It took the type `"a" | (string & {})` for an object, so you couldn't use the field as a `string`. For OpenAPI files, the type is now `"a" | string`. Your editor no longer suggests `"a"` there ([#1054](https://github.com/bcherny/json-schema-to-typescript/pull/1054)).
- **A better command to switch from openapi-typescript.** With `--declarationStyle type`, you can still pass the types where your code expects a `Record<string, unknown>`. See [the docs](https://github.com/bcherny/json-schema-to-typescript/blob/master/docs/openapi.md#switch-from-openapi-typescript) ([#1052](https://github.com/bcherny/json-schema-to-typescript/pull/1052)):

  ```sh
  npx json2ts -i openapi.yaml -o api.ts --declarationStyle type --ignoreMinAndMaxItems --removeOptionalIfDefaultExists
  ```

**All schemas**

- **`--ignoreMinAndMaxItems` keeps the length of a list that has a type for each item** ([#1052](https://github.com/bcherny/json-schema-to-typescript/pull/1052)):

  ```ts
  // {"prefixItems": [{"type": "number"}, {"type": "string"}], "minItems": 2, "maxItems": 2}
  [number, string, ...unknown[]] // before
  [number, string]               // after
  ```

- **With `additionalProperties: false`, an object that lists its values in `enum` or `const` no longer rejects them.** For `{"type": "object", "enum": [{"id": 1}]}`, the type was `{[k: string]: never}`. It is now `{[k: string]: unknown}` ([#1057](https://github.com/bcherny/json-schema-to-typescript/pull/1057)).
- **You can pass the old option `format` again,** also as `--no-format`. Version 18.0 rejected it, which broke scripts written for older versions. It does nothing, because `json2ts` always formats the output ([#1055](https://github.com/bcherny/json-schema-to-typescript/pull/1055)).
- **On Node.js 18 and other versions before 20.16, the error now says that your Node.js is too old,** and names the version you need. It used to say `there are no files in a browser`. `compile()` also no longer downloads `$ref`s there, because it can't keep them out of private networks on those versions ([#1055](https://github.com/bcherny/json-schema-to-typescript/pull/1055)).

## 18.4.0

**Coming from version 17 or older?** Your generated types will change. The [upgrade guide](https://github.com/bcherny/json-schema-to-typescript/blob/master/docs/upgrading.md) lists the type errors you may see, and how to fix each. You need Node.js 22.19.

Coming from an earlier version 18? Two changes can give you a new error: the fix for types with `additionalProperties: false`, and the stricter `--check`. Both are below, with what to do.

- **Generate validators for many schemas together.** `--validators` now works with [one output for all schemas](https://github.com/bcherny/json-schema-to-typescript/blob/master/docs/cli.md#many-schemas-one-output) and with `--imports`, also if the files refer to each other in a circle. In code, `compileToOneFile()` and `compileFiles()` take `validators` too ([#1047](https://github.com/bcherny/json-schema-to-typescript/pull/1047)).

  ```sh
  npx json2ts -i schemas/ -o types.ts --validators
  npx json2ts -i schemas/ -o types/ --validators --imports
  ```

- **Validators are no longer experimental.** Minor versions [don't change](https://github.com/bcherny/json-schema-to-typescript/blob/master/docs/validators.md#what-stays-the-same) how you use `is`, `parse`, `errors` and Standard Schema ([#1047](https://github.com/bcherny/json-schema-to-typescript/pull/1047)).
- **`json2ts init` turns on `additionalProperties: false` in new config files.** With this option, a typo in a property's name is a type error. The default hasn't changed: without the option, types still accept any extra property ([#1045](https://github.com/bcherny/json-schema-to-typescript/pull/1045)).
- **`additionalProperties: false` no longer makes types that reject valid objects.** If only an `if`, `then`, `else` or `dependentSchemas` names some property, the type now accepts extra properties. Before, it rejected that one: in a Chrome extension's manifest, a keyboard shortcut's type was `never`. [OpenAPI documents](https://github.com/bcherny/json-schema-to-typescript/blob/master/docs/openapi.md) have this option by default, so the same goes for them ([#1045](https://github.com/bcherny/json-schema-to-typescript/pull/1045)).

  If your schemas have such an object, you may see one of these errors:
  - `An interface can only extend an object type`: the type is now a union (`A | B`). Write `type Mine = Payment & {…}` instead of `interface Mine extends Payment {…}`.
  - `has no exported member 'Payment'`: you have one output for many schemas, and two of them have a `Payment` that is no longer the same. Import the new name, such as `OrderPayment`.

- **Read a schema from a URL,** also from a server on your own machine. With `--watch`, `json2ts` asks the server again every few seconds, so your types follow your API while you work on it. It also works in a config file and with `compileFromFile`. See [the docs](https://github.com/bcherny/json-schema-to-typescript/blob/master/docs/cli.md#a-schema-at-a-url) ([#1043](https://github.com/bcherny/json-schema-to-typescript/pull/1043)).

  ```sh
  npx json2ts -i 'http://localhost:3000/openapi.json' -o api.ts
  ```

- **`--check` also fails if a schema is gone and its types are still there.** It lists those files, for you to delete. If another command writes to the same directory, or to a folder in it, have it write somewhere else, or list both in a [config file](https://github.com/bcherny/json-schema-to-typescript/blob/master/docs/cli.md#config-file) ([#1048](https://github.com/bcherny/json-schema-to-typescript/pull/1048)).
- **`--bannerComment` can be the path of a file:** `json2ts -i person.json -o person.d.ts --bannerComment ./banner.txt`. `json2ts` writes the content of `banner.txt` at the top of `person.d.ts` ([#255](https://github.com/bcherny/json-schema-to-typescript/issues/255), thanks to @Gaoshou101 for [#980](https://github.com/bcherny/json-schema-to-typescript/pull/980)).
- **`propertyNames` with a `oneOf` lists the keys,** as it does with an `enum` ([#1001](https://github.com/bcherny/json-schema-to-typescript/pull/1001) by @Bres777):

  ```ts
  // {"propertyNames": {"oneOf": [{"const": "monday"}, {"const": "sunday"}]}, "additionalProperties": {"type": "number"}}
  {[k: string]: number}               // before
  {monday?: number; sunday?: number}  // after
  ```

- **Three more mistakes in a schema get a clear error,** with the line:
  - A single schema where `allOf`, `anyOf` or `oneOf` needs a list. This crashed with `members.map is not a function` ([#938](https://github.com/bcherny/json-schema-to-typescript/pull/938) by @chessing234).
  - `patternProperties` that aren't an object, such as `"patternProperties": "^a"`. This gave a wrong type ([#946](https://github.com/bcherny/json-schema-to-typescript/pull/946) by @chessing234).
  - `additionalProperties` or `unevaluatedProperties` that aren't a schema or a boolean, such as `"false"` in quotes. This gave a wrong type too (thanks to @chessing234 for [#939](https://github.com/bcherny/json-schema-to-typescript/pull/939)).
- **Editors no longer show the description of an array's items as part of `@maxItems`.** The comment now has it before that tag ([#1002](https://github.com/bcherny/json-schema-to-typescript/pull/1002) by @Bres777).
- **Large schemas compile faster** if many `$ref`s have a description beside them, as in many OpenAPI documents. For Amazon EC2's API, `json2ts` takes about 3 seconds instead of 6. The types stay the same ([#1044](https://github.com/bcherny/json-schema-to-typescript/pull/1044)).

## 18.3.0

- **Use a generated validator as a tool for an AI model.** Pass `--validators` and `--exportSchema` together, and the [AI SDK](https://ai-sdk.dev) and version 2 of the [MCP TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk) take `Person` as it is. They tell the model what the input looks like, check it, and know its type. See [the docs](https://github.com/bcherny/json-schema-to-typescript/blob/master/docs/validators.md#tools-for-ai-models) ([#1042](https://github.com/bcherny/json-schema-to-typescript/pull/1042)).

  ```sh
  npx json2ts -i person.json -o person.ts --validators --exportSchema
  ```

  ```ts
  import {tool} from 'ai'
  import {Person} from './person.js'

  const addPerson = tool({
    inputSchema: Person,
    execute: async person => `Added ${person.name}` // person is a Person
  })
  ```

- **`json2ts` says what it wrote,** such as `Wrote person.d.ts with Person and Address (95 ms)`. Before, it printed nothing. If you don't pass an output path, it still prints only the types ([#1035](https://github.com/bcherny/json-schema-to-typescript/pull/1035)).

## 18.2.0

### Types for a whole API

Pass an [OpenAPI](https://www.openapis.org) document, which describes a web API, and you get types for its paths, parameters, requests and responses. Until now, you only got a warning.

```sh
npx json-schema-to-typescript -i openapi.yaml -o api.ts
```

```ts
import createClient from 'openapi-fetch'
import type {paths} from './api.js'

const client = createClient<paths>({baseUrl: 'https://example.com'})
const {data} = await client.GET('/pets/{id}', {params: {path: {id: '1'}}})
```

It reads OpenAPI 3.0, 3.1 and 3.2, and works with TypeScript 7. With `--validators`, it also checks requests and responses. If you use openapi-typescript, which [hasn't had an update since September](https://github.com/openapi-ts/openapi-typescript/issues/2874), you can [switch by replacing one command](https://github.com/bcherny/json-schema-to-typescript/blob/master/docs/openapi.md#switch-from-openapi-typescript) ([#1032](https://github.com/bcherny/json-schema-to-typescript/pull/1032)).

### Also in this version

- **With `removeOptionalIfDefaultExists`, a `nullable` property that has a `default` is required too,** like any other with a `default`: `size: number | null`, not `size?: number | null` ([#1032](https://github.com/bcherny/json-schema-to-typescript/pull/1032)).
- **Standard input can be YAML,** for schemas too: `cat openapi.yaml | npx json2ts > api.ts`.
- **The docs are in the package.** Read the ones for your version, in `node_modules/json-schema-to-typescript/docs`.
- **`json-schema-to-typescript` is a second name for the `json2ts` command,** also in a script of your `package.json`. Before, only `npx` knew it.
- **The error "Maximum call stack size exceeded" names the likely cause** if that is a schema in its own `anyOf` or `oneOf`, such as `{"definitions": {"B": {"anyOf": [{"$ref": "#/definitions/B"}, …]}}}` ([#1030](https://github.com/bcherny/json-schema-to-typescript/pull/1030)).

## 18.1.0

- **Check data with your types.** Types can't tell whether a request or a file has the right shape, since they are gone when your program runs. With `--validators`, or `validators: true` in code or a config file, the output also has the code that checks it, dates and emails included. You need no other package. See [the docs](https://github.com/bcherny/json-schema-to-typescript/blob/master/docs/validators.md).

  ```sh
  npx json2ts -i person.json -o person.ts --validators
  ```

  ```ts
  import {Person} from './person.js'

  const person = Person.parse(await request.json()) // a Person, or an error that says all that is wrong
  ```

  This is experimental, so tell us what you think.

- **Or check it with Ajv.** If you already use it, or want another validator: With `--exportSchema=ajv`, each generated file also exports its schema, such as `PersonSchema` for `Person`. [Ajv](https://ajv.js.org) then knows the type of the data that it checked. `--exportSchema` alone is for any other validator. See [the docs](https://github.com/bcherny/json-schema-to-typescript/blob/master/docs/cli.md#check-data-while-your-program-runs).

  ```ts
  import {Ajv} from 'ajv'
  import {PersonSchema} from './types/person.js'

  const isPerson = new Ajv().compile(PersonSchema)
  if (isPerson(data)) {
    console.log(data.name) // data is a Person here
  }
  ```

- **One config file can replace your own script.** List your schemas and options in a `json2ts.config.ts`. Then `json2ts` generates all of the types, `json2ts --watch` keeps them up to date, and `json2ts --check` checks them in CI. `npx json2ts init` writes the file for you. See [the docs](https://github.com/bcherny/json-schema-to-typescript/blob/master/docs/cli.md#config-file).

  ```ts
  import {defineConfig} from 'json-schema-to-typescript'

  export default defineConfig([
    {input: 'schemas', output: 'src/types', additionalProperties: false},
    {input: () => schemaFromCode(), output: 'src/order.d.ts'},
  ])
  ```

  Nothing changes in a project without such a file.
- **A draft 3 schema that [`extends`](https://datatracker.ietf.org/doc/html/draft-zyp-json-schema-03#section-5.26) others compiles in more cases where they disagree,** for example on whether a property is required ([#1012](https://github.com/bcherny/json-schema-to-typescript/pull/1012)). TypeScript doesn't let an `interface` extend both, so it is a `type` now:

  ```ts
  // {"extends": [{"$ref": "a.json"}, {"$ref": "b.json"}]}, and only b.json requires "id"
  export interface C extends A, B {}  // before: error TS2320
  export type C = A & B               // after
  ```

  Types that compiled with `strictNullChecks` stay the same. If you use `skipLibCheck`, which hid the error, and add to such an `interface`, write `type Mine = C & {…}` instead.

- **A Vite plugin keeps your types up to date** while the dev server runs, and generates them before a build. It reads the same config file. See [the docs](https://github.com/bcherny/json-schema-to-typescript/blob/master/docs/cli.md#with-vite).

  ```ts
  // vite.config.ts
  import {defineConfig} from 'vite'
  import {vitePlugin as json2ts} from 'json-schema-to-typescript'

  export default defineConfig({plugins: [json2ts()]})
  ```

- **Faster.** `json2ts` takes about 10% less time, and gives the same types.

## 18.0.0

Editing a schema no longer renames unrelated types, types follow the JSON Schema specification more closely, mistakes in schemas and flags are reported, and the install is about 14 MB smaller.

To upgrade (from version 16 or earlier, or from json-schema-to-typescript-lite, follow [the upgrade guide](https://github.com/bcherny/json-schema-to-typescript/blob/master/docs/upgrading.md) instead, which is also in the package as `docs/upgrading.md`):

1. Use TypeScript 4.4 or later. If you set `format`, `style` or `$refOptions`, or use Prettier or Lodash without listing them in your `package.json`, read "The package" below.
2. Delete the old output and generate it again. Fix the mistakes that are now errors.
3. Compile your code, and fix the imports of renamed types.

What most people will see:

```ts
// Two schemas titled "Address" are named after their place, not numbered
{home?: Address; server?: Address1}           // before
{home?: HomeAddress; server?: ServerAddress}  // after

// "patternProperties": {"^x-": {"type": "number"}} is only for the keys that match
{name?: string; [k: string]: number | string | undefined}          // before
{name?: string; [k: `x-${string}`]: number; [k: string]: unknown}  // after
```

Below is the complete list, to look things up in. All of it is breaking, except the last part.

### The command line

- **A glob keeps your folders.** With `-i 'schemas/**/*.json' -o out`, `schemas/v2/address.json` now goes to `out/v2/address.d.ts`, not `out/address.d.ts`. Update imports of the files that moved ([#360](https://github.com/bcherny/json-schema-to-typescript/issues/360), [#922](https://github.com/bcherny/json-schema-to-typescript/issues/922)).
- **Several schemas without an output path are printed as one file.** `json2ts -i schemas/ > types.d.ts` gave the types of one after another, with some declared twice, which doesn't compile. Now each is there once ([#272](https://github.com/bcherny/json-schema-to-typescript/issues/272), [#993](https://github.com/bcherny/json-schema-to-typescript/pull/993)).
- **An unknown flag is an error.** Before, a misspelled one was ignored. `json2ts --help` lists them all ([#906](https://github.com/bcherny/json-schema-to-typescript/issues/906) by @chessing234, [#922](https://github.com/bcherny/json-schema-to-typescript/issues/922)).
- **`json2ts` never replaces a JSON or YAML file with types.** `json2ts a.json b.json`, which an unquoted `*.json` can turn into, used to overwrite `b.json`. It is now an error ([#974](https://github.com/bcherny/json-schema-to-typescript/pull/974)).
- **A folder or glob without any schemas is an error,** and so is an empty path, such as `json2ts a.json "$OUT"` with `OUT` unset. Leave the path out to print the types ([#974](https://github.com/bcherny/json-schema-to-typescript/pull/974)).

### New errors

- **An invalid `type` or `properties`,** such as `"type": "strng"`. It used to accept any object ([#471](https://github.com/bcherny/json-schema-to-typescript/issues/471), [#893](https://github.com/bcherny/json-schema-to-typescript/issues/893) by @rishilifts, [#904](https://github.com/bcherny/json-schema-to-typescript/issues/904) by @chessing234, [#928](https://github.com/bcherny/json-schema-to-typescript/issues/928)).
- **A malformed `description`, `enum` or `tsEnumNames`,** also where it didn't crash before. Definitions that nothing uses are only checked with `unreachableDefinitions`, `--imports` or `compileFiles()` ([#928](https://github.com/bcherny/json-schema-to-typescript/issues/928)).
- **A `$ref` in place of a whole `properties`, `patternProperties` or `required` that can't be followed,** for example because `$refOptions.resolve.external` is off. It gave a property called `$ref` ([#952](https://github.com/bcherny/json-schema-to-typescript/issues/952)).
- **A malformed `tsEnumNames` or `deprecated` throws `UserError`,** not `ValidationError`. The package exports both ([#928](https://github.com/bcherny/json-schema-to-typescript/issues/928)).

### The package

- **Lodash is no longer installed with it.** If your code imports it, run `npm install lodash` ([#932](https://github.com/bcherny/json-schema-to-typescript/issues/932)).
- **Prettier is no longer installed with it.** We lay out the output ourselves, and it looks the same, now also in browsers and on edge runtimes ([#189](https://github.com/bcherny/json-schema-to-typescript/issues/189), [#684](https://github.com/bcherny/json-schema-to-typescript/issues/684), [#954](https://github.com/bcherny/json-schema-to-typescript/pull/954)):
  - If you run Prettier yourself, run `npm install --save-dev prettier`. The command line still follows your Prettier config if Prettier is installed.
  - Remove `format: false` and `--no-format`. The output is always laid out. Without formatting, large schemas compiled up to a quarter faster than they do now.
  - `style` only takes `bracketSpacing`, `endOfLine`, `objectWrap`, `printWidth`, `quoteProps`, `semi`, `singleQuote`, `tabWidth`, `trailingComma` and `useTabs`. Other options, such as `plugins`, have no effect.
  - Your own code in `tsType`, `formatTypes` and `bannerComment` is printed as you wrote it, and not checked for mistakes. To format it, run `prettier --write` on the output.
- **json-schema-ref-parser is no longer installed with it.** In [`$refOptions`](https://github.com/bcherny/json-schema-to-typescript/blob/master/docs/options.md#refs-to-other-files) ([#947](https://github.com/bcherny/json-schema-to-typescript/issues/947)):
  - These are gone, and an error: `continueOnError`; `encoding` and `allowEmpty` in `parse`; `cloneReferences`, `excludedPathMatcher`, `mergeKeys`, `onCircular` and `preservedProperties` in `dereference`.
  - Your own `read` and `parse` functions return a value or a promise, and get no callback. Their file has a `url`, `extension` and `data`, and no `hash`, `reference` or `baseUrl`. A local file's `url` is its path.
  - A `$ref` that can't be followed throws `UserError`.
- **The package no longer contains its source code, `src/`,** which nothing in it uses. If you import from `json-schema-to-typescript/src`, import from `json-schema-to-typescript` ([#997](https://github.com/bcherny/json-schema-to-typescript/pull/997)).
- **The `cwd` option must be a string.** `null` and a repeated `--cwd` gave a path that doesn't exist ([#932](https://github.com/bcherny/json-schema-to-typescript/issues/932)).

### Type names

- **Types that want the same name are named after their place in the schema** ([the rules](https://github.com/bcherny/json-schema-to-typescript/blob/master/docs/json-schema.md#type-names)). Enums too: `State1` is now, for example, `SpaceState`. Definitions keep their names. If you had both `Address` and `Address1`, also check your imports of `Address`: it can now be the other type. To choose a name, change the title or set [`customName`](https://github.com/bcherny/json-schema-to-typescript/blob/master/docs/options.md) ([#935](https://github.com/bcherny/json-schema-to-typescript/issues/935)).
- **Types are no longer named after a whole URL.** If a schema has a URL as its `$id` and no `title`, its type is now named after its file, or the name you pass to `compile()`. A type inside a schema is named after the last part of its URL, or after all of it if another type wants the same name. If a definition had the file's name, such as `Order` in `order.json`, that is now the type of the whole file, and the definition is `Order1` or named after its place. To keep an old name, set it as the `title` ([#998](https://github.com/bcherny/json-schema-to-typescript/pull/998)):

  ```ts
  // github-action.json: {"$id": "https://json.schemastore.org/github-action.json", …}
  export interface HttpsJsonSchemastoreOrgGithubActionJson { // before
  export interface GithubAction {                            // after
  ```

- **Identical schemas with the same title share one type,** also if their descriptions differ. Import `Point` instead of `Point1` ([#510](https://github.com/bcherny/json-schema-to-typescript/issues/510)).
- **The title of a plain type, such as `string` or `string[]`, is a comment.** To keep a type that you can import, move the schema to `definitions` ([#373](https://github.com/bcherny/json-schema-to-typescript/issues/373)):

  ```ts
  // {"surname": {"type": "string", "title": "Family name"}}
  surname?: FamilyName               // before, with `export type FamilyName = string`
  /** Family name */ surname?: string // after
  ```

- **A dot no longer cuts off a name.** `compile(schema, 'user.v1')` and `compileFromFile('user.v1.json')` give `UserV1`, not `User` ([#898](https://github.com/bcherny/json-schema-to-typescript/issues/898) by @chessing234).
- **Titles in any script are names.** `住所` was `NoName` ([#279](https://github.com/bcherny/json-schema-to-typescript/issues/279), [#891](https://github.com/bcherny/json-schema-to-typescript/issues/891) by @Premdakshin-NAVA).
- **A definition with `allOf`, `anyOf` or `oneOf` next to other keywords is one type.** Before, it could be split into `Step` and `Step1`, or lose a part. If it has `tsEnumNames`, use `SizeEnum.Small` where you used `Size.Small` ([#894](https://github.com/bcherny/json-schema-to-typescript/issues/894) by @ramikg).

### Types that change

- **`patternProperties` only apply to the keys that match** ([#518](https://github.com/bcherny/json-schema-to-typescript/issues/518)). There is an example at the top.
  - A pattern that lists its keys, such as `^(get|put)$`, gives properties: `{get?: Operation; put?: Operation}`.
  - Other keys are `unknown`. For an error on them, add `"additionalProperties": false`.
  - A pattern that TypeScript can't express, such as `^[a-z]+$`, still applies to more keys than it should.
- **`dependentRequired`, and `dependencies` that are lists, are part of the type.** They were ignored. The type is now a union, so write `type Mine = Payment & {…}` instead of `interface Mine extends Payment {…}` ([#169](https://github.com/bcherny/json-schema-to-typescript/issues/169)):

  ```ts
  // {"title": "Payment", "properties": {"card": …, "address": …}, "dependentRequired": {"card": ["address"]}}
  interface Payment {card?: number; address?: string}                                    // before
  type Payment = ({card?: never} | {address: string}) & {card?: number; address?: string} // after
  ```

- **`properties` or `items` without a `type` no longer rule out the other types that a schema names** ([#962](https://github.com/bcherny/json-schema-to-typescript/pull/962)):

  ```ts
  // {"properties": {"a": {"type": "string"}}, "anyOf": [{"type": "string"}, {"type": "object"}]}
  (string | {[k: string]: unknown}) & {a?: string; [k: string]: unknown} // before: `"x"` is an error
  string | {a?: string; [k: string]: unknown}                            // after
  ```

- **`not` is part of the type.** It used to be ignored ([#967](https://github.com/bcherny/json-schema-to-typescript/pull/967)):

  ```ts
  // {"properties": {"id": …, "url": …}, "not": {"required": ["id", "url"]}}
  {id?: string; url?: string}                                    // before
  ({id?: never} | {url?: never}) & {id?: string; url?: string}   // after
  ```

  `{"not": {"required": ["id"]}}` is `{id?: never}`, and `{"not": {}}` is `never`. A `not` also takes types out of a `type` list, and values out of an `enum`. Other uses are still ignored.

- **`if`, `then` and `else` are part of the type,** if the `if` tests a property for some of the values that the schema lists. They were ignored. The type is now a union, so write `type Mine = Delivery & {…}` instead of `interface Mine extends Delivery {…}` ([#426](https://github.com/bcherny/json-schema-to-typescript/issues/426), [#985](https://github.com/bcherny/json-schema-to-typescript/pull/985)):

  ```ts
  // {"title": "Delivery", "properties": {"by": {"enum": ["email", "post"]}, "to": …}, "required": ["by"],
  //  "if": {"properties": {"by": {"const": "email"}}}, "then": {"required": ["to"]}}
  {by: 'email' | 'post'; to?: string}                                              // before
  ({by: 'email'; to: string} | {by: 'post'}) & {by: 'email' | 'post'; to?: string} // after
  ```

  A `then` or `else` with `"additionalProperties": false` makes a closed object, so a wrong key no longer fits ([#992](https://github.com/bcherny/json-schema-to-typescript/pull/992)).

  See [what is supported](https://github.com/bcherny/json-schema-to-typescript/blob/master/docs/json-schema.md).

- **`"additionalProperties": false` also counts for the `anyOf`, `oneOf` or `allOf` next to it.** An object with a wrong key used to fit the type. Members that are a `$ref` or have a name, such as a `title` or one from `customName`, stay as they are ([#977](https://github.com/bcherny/json-schema-to-typescript/pull/977)):

  ```ts
  // {"properties": {"a": …, "b": …}, "additionalProperties": false, "anyOf": [{"properties": {"a": {}}, "required": ["a"]}, …]}
  ({a: unknown; [k: string]: unknown} | …) & {a?: string; b?: string} // before: `{a: '', wrong: 1}` fits
  ({a: unknown} | …) & {a?: string; b?: string}                       // after
  ```

- **An object can't mix the members of a `oneOf` or `anyOf` where the schema doesn't allow it.** That is the case if they are closed, or if a `oneOf` lists the same properties for all and only requires different ones ([#343](https://github.com/bcherny/json-schema-to-typescript/issues/343), [#995](https://github.com/bcherny/json-schema-to-typescript/pull/995)):

  ```ts
  // {"oneOf": [{"properties": {"path": …}, "required": ["path"], "additionalProperties": false}, {… "git" …}]}
  {path: string} | {git: string}                               // before: `{path: '', git: ''}` fits
  {path: string; git?: never} | {git: string; path?: never}    // after
  ```

  To find out which one you have, replace `if ('path' in source)` with `if (source.path !== undefined)`. A long union can take more lines. With `unknownAny: false` or `removeOptionalIfDefaultExists`, nothing changes.

- **The option `additionalProperties: false` leaves a plain `{"type": "object"}` open.** Version 17 closed it, so that nothing fit but `{}`. If you added `"additionalProperties": true` to your schemas for that, you can remove it. For an object without any keys, set `"additionalProperties": false` in the schema ([#1016](https://github.com/bcherny/json-schema-to-typescript/pull/1016)):

  ```ts
  // {"properties": {"name": {"type": "string"}, "extra": {"type": "object"}}}
  {name?: string; extra?: {[k: string]: never}}   // before
  {name?: string; extra?: {[k: string]: unknown}} // after
  ```

- **An object is no longer `unknown` if it has an `anyOf` or `oneOf` that says nothing about its keys** ([#1024](https://github.com/bcherny/json-schema-to-typescript/pull/1024)):

  ```ts
  // {"type": "object", "anyOf": [{"minProperties": 1}, {"description": "No keys"}]}
  unknown                  // before
  {[k: string]: unknown}   // after
  ```

- **Editors suggest the listed values where any other string is allowed too.** TypeScript turns `"bash" | string` into `string`, so there was nothing to suggest. The type accepts the same values as before. One thing differs: `Record<Shell, number>` now requires the listed keys. Write `Record<string, number>` for the old type ([#1009](https://github.com/bcherny/json-schema-to-typescript/pull/1009)):

  ```ts
  // "Shell": {"anyOf": [{"enum": ["bash", "pwsh"]}, {"type": "string"}]}
  type Shell = 'bash' | 'pwsh' | string        // before
  type Shell = 'bash' | 'pwsh' | (string & {}) // after
  ```

- **`{"additionalProperties": true}` with nothing else is `unknown`,** as [the specification](https://json-schema.org/draft-07/json-schema-validation#rfc.section.6.5.6) says. For an object, add `"type": "object"` ([#961](https://github.com/bcherny/json-schema-to-typescript/pull/961)).
- **`propertyNames` with an `enum` or a `const` lists the keys:** `{monday?: number; tuesday?: number}`, not `{[k: string]: number}` ([#337](https://github.com/bcherny/json-schema-to-typescript/issues/337), thanks to @chessing234 for [#905](https://github.com/bcherny/json-schema-to-typescript/pull/905)).
- **`unevaluatedItems` closes a tuple, or types the rest of it,** as `additionalItems` does ([#957](https://github.com/bcherny/json-schema-to-typescript/issues/957)).
- **`@minItems` and `@maxItems` comments are left out where the type shows them,** as in `[string, string]` ([#536](https://github.com/bcherny/json-schema-to-typescript/issues/536), [#936](https://github.com/bcherny/json-schema-to-typescript/issues/936)).
- **`$ref`s follow the `$id` around them,** as [the specification](https://json-schema.org/draft/2020-12/json-schema-core#section-8.2.1) says. In a definition with an `$id`, `"$ref": "#"` is that definition, not the whole document. If you only want a name, use a `title` instead of an `$id` ([#947](https://github.com/bcherny/json-schema-to-typescript/issues/947)).
- **[`$dynamicRef`](https://json-schema.org/draft/2020-12/json-schema-core#dynamic-ref) and [`$recursiveRef`](https://json-schema.org/draft/2019-09/json-schema-core#recursive-ref) have a type** where they can only lead to one. They were `unknown` ([#947](https://github.com/bcherny/json-schema-to-typescript/issues/947)).
- **`const` values keep their exact type.** Keys in them such as `$ref` or `extends` were read as part of the schema ([#873](https://github.com/bcherny/json-schema-to-typescript/issues/873) by @lprnmns, [#934](https://github.com/bcherny/json-schema-to-typescript/issues/934)).
- **A tuple that would take more than about 100,000 characters has optional items:** `[A?, B?, ...unknown[]]` ([#929](https://github.com/bcherny/json-schema-to-typescript/issues/929)).
- **[`extends`](https://datatracker.ietf.org/doc/html/draft-zyp-json-schema-03#section-5.26) in a type without a name is no longer lost.** With a single schema (`"extends": {…}`), `minItems`, `maxItems` and `"additionalProperties": false` in it now count too ([#934](https://github.com/bcherny/json-schema-to-typescript/issues/934), [#935](https://github.com/bcherny/json-schema-to-typescript/issues/935), [#937](https://github.com/bcherny/json-schema-to-typescript/issues/937), [#940](https://github.com/bcherny/json-schema-to-typescript/issues/940)).
- **Schemas under other keys, as in OpenAPI's `components.schemas`, get no made-up `required` and `additionalProperties`** ([#934](https://github.com/bcherny/json-schema-to-typescript/issues/934)).

If you use these options:

- **`declareExternallyReferenced: false` leaves out only types from other files.** Before, it left out almost every type ([#311](https://github.com/bcherny/json-schema-to-typescript/issues/311), [#930](https://github.com/bcherny/json-schema-to-typescript/issues/930)):
  - Types from the same file are declared. If you declared them yourself, for example in `bannerComment`, remove those lines.
  - Enums from other files are no longer declared. Import them. If the other file's output lacks one, compile that file with `unreachableDefinitions: true`.
  - A type from another file is still declared if that file's output never has a type of that name.
- **`ignoreMinAndMaxItems` no longer rejects short tuples.** `[string, number, ...unknown[]]` is now `[] | [string] | [string, number, ...unknown[]]`, as [the specification](https://json-schema.org/draft-07/json-schema-validation#rfc.section.6.4.1) says. For the old type, add `minItems: 2` to the schema ([#926](https://github.com/bcherny/json-schema-to-typescript/issues/926)).
- **`unknownAny: false` no longer rejects valid data.** `{a?: any; [k: string]: boolean}`, where `{a: 1}` is an error, is now `{a?: any; [k: string]: any}` ([#933](https://github.com/bcherny/json-schema-to-typescript/issues/933)).

### Not breaking

- **Many schemas can go into one file.** With `json2ts -i schemas/ -o types.d.ts`, a type that several schemas use is declared once, and different types with the same name are named after their files, such as `PersonKind` and `CompanyKind` ([#272](https://github.com/bcherny/json-schema-to-typescript/issues/272), [#993](https://github.com/bcherny/json-schema-to-typescript/pull/993)).
- **Errors show the place in the file.** All mistakes in all files are listed at once, with the line and, for a misspelled type, definition, file or flag, what you may have meant:

  ```
  error: "strng" is not a type. Did you mean "string"?

    person.json:4:22
    3 |   "properties": {
    4 |     "name": {"type": "strng"}
      |                      ^^^^^^^
  ```

  The errors that `compileFromFile()` and `compileFiles()` throw say the same in their `message`. For a schema that breaks a rule, such as `minItems` above `maxItems`, they no longer print it to the console as well ([#990](https://github.com/bcherny/json-schema-to-typescript/pull/990)).
- **Types for arrays with a `maxItems` can be far smaller.** `maxItems: 20` gives a union of 21 tuples, which had the array's items 210 times. If a name for them makes the output shorter, they are now declared once. One schema's types went from 435 KB to 36 KB. The name comes from the type and property that they are in, unless you give the items a `title` ([#1006](https://github.com/bcherny/json-schema-to-typescript/pull/1006)). These types come after the ones that use them, so if your code takes the first type in the output for the type of the whole schema, they don't change that ([#1015](https://github.com/bcherny/json-schema-to-typescript/pull/1015)):

  ```ts
  // "maxItems": 3 for the property "friends" of "Person"
  friends?: [] | [{name: string; …}] | [{name: string; …}, {name: string; …}] | …  // before
  friends?: [] | [PersonFriendsItem] | [PersonFriendsItem, PersonFriendsItem] | …  // after
  ```

- **Comments say what a property's `default` is,** so that your editor shows what happens if you leave it out. A default of more than 100 characters is left out. The types stay the same, but expect many changed lines when you generate them again (based on [#987](https://github.com/bcherny/json-schema-to-typescript/pull/987) by @Bres777, [#1010](https://github.com/bcherny/json-schema-to-typescript/pull/1010)):

  ```ts
  // {"type": "number", "description": "In seconds", "default": 30}
  /**
   * In seconds
   *
   * @default 30
   */
  timeout?: number
  ```

- **`json2ts` takes half the time to start.** A small schema takes 60 ms instead of 110 ms. It only loads Prettier if there is a Prettier config, and [keeps its compiled code](https://nodejs.org/api/module.html#module-compile-cache) in your cache folder. To turn that off, set `NODE_DISABLE_COMPILE_CACHE=1` ([#990](https://github.com/bcherny/json-schema-to-typescript/pull/990)).
- **`json2ts --version`** prints the version, and `json2ts` alone in a terminal prints the help instead of waiting for input ([#990](https://github.com/bcherny/json-schema-to-typescript/pull/990)).
- **A warning for input that is no schema,** such as sample data, whose type would just be `unknown`. For an OpenAPI document, it links to [how to type the schemas in it](https://github.com/bcherny/json-schema-to-typescript/blob/master/docs/api.md#openapi-documents) ([#990](https://github.com/bcherny/json-schema-to-typescript/pull/990), [#1007](https://github.com/bcherny/json-schema-to-typescript/pull/1007)).
- **A warning for an enum in a `.d.ts` file.** `tsEnumNames` makes one, and bundlers and `isolatedModules` can't read its values there. [Write it to a `.ts` file](https://github.com/bcherny/json-schema-to-typescript/blob/master/docs/json-schema.md#choose-the-type-yourself) instead. The output hasn't changed ([#1005](https://github.com/bcherny/json-schema-to-typescript/pull/1005)).
- **`--watch` updates your types whenever you save a schema.** Run `json2ts -i schemas -o types --watch` while you work. It only compiles what changed, which takes a few hundredths of a second, so you no longer need a tool such as nodemon ([how it works](https://github.com/bcherny/json-schema-to-typescript/blob/master/docs/cli.md#keep-types-up-to-date), [#991](https://github.com/bcherny/json-schema-to-typescript/pull/991)).
- **`--check` fails if your types are out of date,** for a project that commits them and wants CI to notice. It lists the files, and writes nothing ([#994](https://github.com/bcherny/json-schema-to-typescript/pull/994)).
- **`compile()` takes a schema from a variable or an imported `.json` file.** In TypeScript, both were an error, `Type 'string' is not assignable to type 'JSONSchema4TypeName'`, so you needed a cast such as `as JSONSchema4`. A misspelled `type` is now reported when you run it, not in your editor. Inside a `not`, or a definition that nothing uses, it isn't reported ([#162](https://github.com/bcherny/json-schema-to-typescript/issues/162), [#253](https://github.com/bcherny/json-schema-to-typescript/issues/253), [#1008](https://github.com/bcherny/json-schema-to-typescript/pull/1008)):

  ```ts
  import person from './person.json'
  const types = await compile(person, 'Person')
  ```

- **`compile` works in browsers without any setup.** Bundlers such as esbuild, Vite and webpack stopped at the Node.js modules that it imported, and it needed a `process`. If you added a polyfill or a plugin for that, you can remove it ([how to use it](https://github.com/bcherny/json-schema-to-typescript/blob/master/docs/api.md#in-a-browser), [#989](https://github.com/bcherny/json-schema-to-typescript/pull/989)).
- **A slow regular expression no longer hangs the compiler.** Some, such as `^(a+)+$` in `patternProperties` or in the `pattern` of an `if`, could take JavaScript forever to test against a key. If one still takes too long, the type is wider: `unknown`, for example ([#988](https://github.com/bcherny/json-schema-to-typescript/pull/988)).
- **Large schemas compile up to twice as fast, with about a quarter less memory** ([#953](https://github.com/bcherny/json-schema-to-typescript/pull/953), [#954](https://github.com/bcherny/json-schema-to-typescript/pull/954)).
- **A `$ref` can lead to an `$anchor` or an `$id`,** such as `{"$ref": "#address"}` ([#947](https://github.com/bcherny/json-schema-to-typescript/issues/947)).
- **A relative `$ref` can lead to a URL next to the schema's `$id`,** as [the specification](https://json-schema.org/draft/2020-12/json-schema-core#section-8.2.1) says. It is downloaded only if there is no such file. To switch downloads off, use `$refOptions: {resolve: {http: false}}` ([#955](https://github.com/bcherny/json-schema-to-typescript/issues/955)).
- **A schema can have both `definitions` and [`$defs`](https://json-schema.org/draft/2020-12/json-schema-core#section-8.2.4),** and both `id` and [`$id`](https://json-schema.org/draft-06/json-schema-release-notes) ([#925](https://github.com/bcherny/json-schema-to-typescript/issues/925), [#944](https://github.com/bcherny/json-schema-to-typescript/issues/944)).
- **`deprecated` can be a text,** such as `"Use port instead"` ([#928](https://github.com/bcherny/json-schema-to-typescript/issues/928)).
- **`unevaluatedProperties` next to a `$ref` and an `allOf` no longer rejects every property** ([#956](https://github.com/bcherny/json-schema-to-typescript/issues/956)).
- **A folder of schemas can be its own output.** `json2ts -i schemas -o schemas` failed the second time, because it read the `.d.ts` files of the first run as schemas. It now skips them, and stops with an error before it replaces one in there that lacks the default banner comment, as you may have written it yourself ([#972](https://github.com/bcherny/json-schema-to-typescript/pull/972)).
- **More paths and files work with `json2ts`:** links to folders, folders with a name like `(group)`, and schemas that start with a byte order mark. Mistakes such as a missing file are one line, without a stack trace ([#974](https://github.com/bcherny/json-schema-to-typescript/pull/974)).
- **A recursive type that allows anything is declared once.** `unreachableDefinitions` could declare it twice, and the output didn't compile ([#976](https://github.com/bcherny/json-schema-to-typescript/pull/976)).

## 17.0.2

Better comments in the generated code. The types stay the same.

- **Deprecated type aliases keep their `@deprecated` tag.** Before, `{"type": "string", "deprecated": true}` in `definitions` lost it, and got an empty comment if it had no description. The tag now comes after the description, so editors show the description again instead of taking it for the reason ([#897](https://github.com/bcherny/json-schema-to-typescript/issues/897) by @chessing234, [#914](https://github.com/bcherny/json-schema-to-typescript/issues/914)).
- **Comments no longer mention `undefined`.** Types from `patternProperties` could say that they were "referenced by `undefined`", if the type they are in has no name ([#161](https://github.com/bcherny/json-schema-to-typescript/issues/161), [#841](https://github.com/bcherny/json-schema-to-typescript/issues/841) by @terminalchai, [#936](https://github.com/bcherny/json-schema-to-typescript/issues/936)).

## 17.0.1

Bug fixes. The types generated for schemas that already compiled stay the same.

- **Two schemas can't overwrite each other's output.** A glob writes every file straight into the output folder, so `schemas/a.json` and `schemas/v2/a.json` both went to `out/a.d.ts`, and one was lost without a word. The command line now stops with an error that names both files. If you see it, a type was already missing from your output. Rename one of them, or pass the folder instead, which keeps its subfolders. The folder must hold only schemas ([#917](https://github.com/bcherny/json-schema-to-typescript/issues/917)):

  ```sh
  json2ts -i 'schemas/**/*.json' -o out   # before: a glob
  json2ts -i schemas -o out               # after: the folder
  ```

- **Large schemas compile faster.** The largest one we test takes about 19% less time ([#916](https://github.com/bcherny/json-schema-to-typescript/issues/916)).
- **`false` works in `--$refOptions` flags.** `'--$refOptions.resolve.external=false'` had no effect ([#923](https://github.com/bcherny/json-schema-to-typescript/issues/923)).
- **`--imports` works with folders that start with a dot.** A type in `.internal/b.ts` was imported from `".internal/b.js"`, which TypeScript can't find, instead of `"./.internal/b.js"` ([#923](https://github.com/bcherny/json-schema-to-typescript/issues/923)).
- **Types load without errors in more projects.** Importing the package with `module: node16` and without `skipLibCheck` failed with TypeScript error TS1541, inside the package's own types ([#551](https://github.com/bcherny/json-schema-to-typescript/issues/551), [#918](https://github.com/bcherny/json-schema-to-typescript/issues/918)).
- **`format: false` no longer loads Prettier.** `compile()` now runs where Prettier can't load, such as Cloudflare Workers ([#679](https://github.com/bcherny/json-schema-to-typescript/issues/679), [#697](https://github.com/bcherny/json-schema-to-typescript/issues/697) by @Zelys-DFKH, [#918](https://github.com/bcherny/json-schema-to-typescript/issues/918)).
- **Debug output is labeled.** With `VERBOSE=1`, lines start with the step they come from, as in `debug parser`, instead of `undefined undefined`. They are colored only in a terminal ([#444](https://github.com/bcherny/json-schema-to-typescript/issues/444), [#736](https://github.com/bcherny/json-schema-to-typescript/issues/736) by @Neal006, [#918](https://github.com/bcherny/json-schema-to-typescript/issues/918)).
- **Malformed schemas get a clear error.** A `description` that isn't a string, or an `enum` or `tsEnumNames` that isn't an array, crashed with an error like `comment.split is not a function`. The error now says what is wrong: `description must be a string, but it is the number 12 (at key "age")` ([#902](https://github.com/bcherny/json-schema-to-typescript/issues/902) and [#903](https://github.com/bcherny/json-schema-to-typescript/issues/903) by @chessing234, [#920](https://github.com/bcherny/json-schema-to-typescript/issues/920)).
- **`*/` in a schema no longer breaks the output.** A `patternProperties` pattern such as `^a*/b*/c$` ended the comment it was quoted in, so compiling failed or gave invalid TypeScript ([#924](https://github.com/bcherny/json-schema-to-typescript/issues/924)).

## 17.0.0

Version 17 generates more accurate types, so your output will change. It also needs Node.js 22.19 or later.

To upgrade:

1. Update Node.js. If you can't yet, stay on 16: `npm install json-schema-to-typescript@16`.
2. Regenerate your types and read the diff. "Types that change" below explains the common differences.
3. Fix imports of generated types that were renamed. Most are numbered copies such as `Address1`, which are now gone.

No option brings back the old types.

### Breaking: requirements and new errors

- **Node.js 22.19 or later is required.** Version 16 is the last to run on Node.js 16, 18 and 20. The new minimum comes from upgrading [$RefParser](https://github.com/APIDevTools/json-schema-ref-parser), which resolves `$ref`s, from 11.9 to 16.0 ([#842](https://github.com/bcherny/json-schema-to-typescript/issues/842), [#890](https://github.com/bcherny/json-schema-to-typescript/issues/890)).
- **`$ref`s to your own network are refused.** This covers HTTP URLs on localhost, private networks (`127.*`, `10.*`, `192.168.*`), internal hosts (`*.internal`, `*.local`) and internal ports (8080, 8443, 5432 and others). If you trust your schemas, allow them with `$refOptions: {resolve: {http: {safeUrlResolver: false}}}` ([#842](https://github.com/bcherny/json-schema-to-typescript/issues/842), [#890](https://github.com/bcherny/json-schema-to-typescript/issues/890)).
- **A `$ref` must lead to a schema.** If it leads to an empty file, `null`, a string, a number or a list, you get an error that names the `$ref`, the file and what was found. Before, this crashed or printed the value as a type. A `$ref` to a list still works where a list belongs, as in `enum: {$ref: …}` ([#877](https://github.com/bcherny/json-schema-to-typescript/issues/877), [#883](https://github.com/bcherny/json-schema-to-typescript/issues/883), [#886](https://github.com/bcherny/json-schema-to-typescript/issues/886), [#910](https://github.com/bcherny/json-schema-to-typescript/issues/910)).
- **The input must be a schema:** an object or a boolean. In a directory or glob, the CLI skips files that hold a list, with a warning ([#877](https://github.com/bcherny/json-schema-to-typescript/issues/877), [#883](https://github.com/bcherny/json-schema-to-typescript/issues/883), [#886](https://github.com/bcherny/json-schema-to-typescript/issues/886), [#910](https://github.com/bcherny/json-schema-to-typescript/issues/910)).
- **`allOf`, `anyOf`, `oneOf` and `prefixItems` must be lists.** `null`, `false` and other values used to be ignored ([#888](https://github.com/bcherny/json-schema-to-typescript/issues/888)).
- **Names in `tsEnumNames` must be different from each other** ([#875](https://github.com/bcherny/json-schema-to-typescript/issues/875)).
- **The `maxItems` option must be a number.** Strings, `true` and `null` used to be accepted ([#880](https://github.com/bcherny/json-schema-to-typescript/issues/880)).
- **Invalid options, and schema files with invalid JSON or YAML, throw `UserError`,** which the package exports, instead of `TypeError` or `RangeError` ([#880](https://github.com/bcherny/json-schema-to-typescript/issues/880), [#885](https://github.com/bcherny/json-schema-to-typescript/issues/885)).
- **YAML files** can use at most about 5,000 merges (`<<: *alias`), and merging a list of anything but mappings is an error, as in version 15 ([#866](https://github.com/bcherny/json-schema-to-typescript/issues/866)).

### Breaking: types that change

#### `$ref` with other keywords next to it

**A description next to a `$ref` no longer creates a copy of the type.** This is the change you are most likely to notice. Replace imports of the numbered copies with the original type.

```json
{
  "home": {"$ref": "#/definitions/address", "description": "Home"},
  "work": {"$ref": "#/definitions/address", "description": "Work"}
}
```

```ts
// before: two identical types, Address and Address1
home?: Address;
work?: Address1;

// after: one type, and the descriptions move to the properties
/**
 * Home
 */
home?: Address;
/**
 * Work
 */
work?: Address;
```

The same goes for `title`, `default`, `examples`, `deprecated`, `readOnly` and custom keywords. A `title` next to a `$ref` no longer names a type. Numbered names that remain may get a different number. For one large schema (FHIR), the output went from 5,153 declarations to 679. Also, a `default` next to `allOf` no longer adds `& string` or `& number`, and an `anyOf` or `allOf` with one member that accepts anything keeps that member's name ([#803](https://github.com/bcherny/json-schema-to-typescript/issues/803), replaces [#683](https://github.com/bcherny/json-schema-to-typescript/issues/683) by @LudaThomas; fixes [#193](https://github.com/bcherny/json-schema-to-typescript/issues/193), [#334](https://github.com/bcherny/json-schema-to-typescript/issues/334), [#363](https://github.com/bcherny/json-schema-to-typescript/issues/363), [#472](https://github.com/bcherny/json-schema-to-typescript/issues/472)).

**Keywords that extend a `$ref` are now added to it.** They used to replace parts of it. This is what the spec says since draft 2019-09.

```json
{"$ref": "#/definitions/person", "properties": {"age": {"type": "number"}}}
```

```ts
// before: a copy of Person that lost its other properties
{age?: number}

// after
Person & {age?: number; [k: string]: unknown}
```

This applies to `properties`, `patternProperties`, `required`, `items`, `prefixItems`, `anyOf`, `allOf` and `oneOf`. Keywords that adjust the type (`type`, `enum`, `const`, `additionalProperties`, `minItems`, `maxItems`, `format`, `tsType`) are still merged into a copy ([#840](https://github.com/bcherny/json-schema-to-typescript/issues/840), fixes [#613](https://github.com/bcherny/json-schema-to-typescript/issues/613)). When both sides have the same keyword and it holds an object, the two are now combined, so a few types gain members ([#842](https://github.com/bcherny/json-schema-to-typescript/issues/842), [#890](https://github.com/bcherny/json-schema-to-typescript/issues/890)).

Also:

- A type under `definitions` or `$defs` in another file keeps its name when you `$ref` that whole file. It used to be written out at each use ([#808](https://github.com/bcherny/json-schema-to-typescript/issues/808), [#724](https://github.com/bcherny/json-schema-to-typescript/issues/724), fixes [#143](https://github.com/bcherny/json-schema-to-typescript/issues/143)).
- A `$ref` next to `tsType` no longer produces `export type X = X` and a renamed `X1` ([#767](https://github.com/bcherny/json-schema-to-typescript/issues/767), from [#712](https://github.com/bcherny/json-schema-to-typescript/issues/712), fixes [#466](https://github.com/bcherny/json-schema-to-typescript/issues/466)).
- In a file reached through a `$ref`, `nullable: true` next to a `$ref` makes that property `X | null`, as in the main file. It no longer changes `X` itself and adds a copy, `X1` ([#776](https://github.com/bcherny/json-schema-to-typescript/issues/776), [#777](https://github.com/bcherny/json-schema-to-typescript/issues/777), follow-up to [#755](https://github.com/bcherny/json-schema-to-typescript/issues/755)).

#### `unknown` instead of an object

**A schema that doesn't say what type it is becomes `unknown`.** It used to become an object type, which wrongly rejected strings, numbers and arrays. Check the type of the value before you use it.

```json
{"description": "Any HTML"}
```

```ts
// before
{[k: string]: unknown}

// after
unknown
```

This applies to schemas with only:

- descriptions and other notes (`title`, `$comment`, `readOnly`, `examples`), limits (`pattern`, `format`, `minimum`, `maxLength`), `nullable`, `$id` or custom keywords. An empty root schema counts too. A root or titled `anyOf`, `oneOf` or `allOf` that comes out as `unknown` keeps its name and comment, where the file used to be empty ([#791](https://github.com/bcherny/json-schema-to-typescript/issues/791), [#707](https://github.com/bcherny/json-schema-to-typescript/issues/707), [#806](https://github.com/bcherny/json-schema-to-typescript/issues/806); fixes [#432](https://github.com/bcherny/json-schema-to-typescript/issues/432), [#654](https://github.com/bcherny/json-schema-to-typescript/issues/654), [#176](https://github.com/bcherny/json-schema-to-typescript/issues/176))
- `not`, `if`/`then`/`else` or `dependencies`, which this tool doesn't support. They no longer add anything to an `allOf` either ([#843](https://github.com/bcherny/json-schema-to-typescript/issues/843))
- `definitions` or `$defs`, at the root of a file: `export type Foo = unknown` replaces `export interface Foo {[k: string]: unknown}`. A root `$ref` to a schema without a type does the same ([#839](https://github.com/bcherny/json-schema-to-typescript/issues/839))

#### Required properties

**A list of alternatives such as "email or phone is required" now works.**

```json
{
  "type": "object",
  "properties": {"email": {"type": "string"}, "phone": {"type": "string"}},
  "additionalProperties": false,
  "anyOf": [{"required": ["email"]}, {"required": ["phone"]}]
}
```

```ts
// before
{[k: string]: unknown} & {email?: string; phone?: string}

// after
({email: string} | {phone: string}) & {email?: string; phone?: string}
```

It works in `anyOf`, `oneOf` and `allOf`. A `required` next to one of them also counts when a member declares the property, which adds `& {key: T}` ([#784](https://github.com/bcherny/json-schema-to-typescript/issues/784), [#788](https://github.com/bcherny/json-schema-to-typescript/issues/788); fixes [#567](https://github.com/bcherny/json-schema-to-typescript/issues/567), [#513](https://github.com/bcherny/json-schema-to-typescript/issues/513), [#381](https://github.com/bcherny/json-schema-to-typescript/issues/381), [#395](https://github.com/bcherny/json-schema-to-typescript/issues/395)). In nested lists, the types of the required properties are found further up instead of being `unknown` ([#844](https://github.com/bcherny/json-schema-to-typescript/issues/844), follow-up to [#784](https://github.com/bcherny/json-schema-to-typescript/issues/784) and [#810](https://github.com/bcherny/json-schema-to-typescript/issues/810)).

- **A required property that isn't in `properties` is no longer dropped.** With `required: ["a", "b"]` and only `a` declared, you now also get `b: unknown`, or the type from `patternProperties` or `additionalProperties` if one applies ([#810](https://github.com/bcherny/json-schema-to-typescript/issues/810)).
- **`minProperties` can make properties required.** If an object allows no other properties and needs at least as many as it declares, all of them are required ([#771](https://github.com/bcherny/json-schema-to-typescript/issues/771), continues [#737](https://github.com/bcherny/json-schema-to-typescript/issues/737) by @Neal006, fixes [#565](https://github.com/bcherny/json-schema-to-typescript/issues/565)).

#### Objects

- **`unevaluatedProperties` works like `additionalProperties`.** `false` removes the index signature (`[k: string]: unknown`), including on most `allOf`, `anyOf` and `oneOf`, and a schema sets its type. If both keywords are present, `additionalProperties` wins. The index signature stays when other properties could come from `if`/`then`/`else`, `dependentSchemas`, `$dynamicRef` or a `$ref` with other keywords, or when `unevaluatedProperties` is a schema next to `allOf`, `anyOf` or `oneOf` ([#782](https://github.com/bcherny/json-schema-to-typescript/issues/782), continues [#738](https://github.com/bcherny/json-schema-to-typescript/issues/738) by @Neal006; [#798](https://github.com/bcherny/json-schema-to-typescript/issues/798); fixes [#442](https://github.com/bcherny/json-schema-to-typescript/issues/442)).
- **An object that allows no properties is `{[k: string]: never}`, not `{}`.** In TypeScript, `{}` accepts almost any value. With the `additionalProperties: false` option, this includes every plain `{"type": "object"}` ([#781](https://github.com/bcherny/json-schema-to-typescript/issues/781), continues [#700](https://github.com/bcherny/json-schema-to-typescript/issues/700) by @Souptik96, fixes [#486](https://github.com/bcherny/json-schema-to-typescript/issues/486), [#557](https://github.com/bcherny/json-schema-to-typescript/issues/557)). It also applies to an empty object in a `const` or `enum` ([#856](https://github.com/bcherny/json-schema-to-typescript/issues/856)), and to objects that only hold definitions when you use `unreachableDefinitions` ([#881](https://github.com/bcherny/json-schema-to-typescript/issues/881)).
- **`additionalProperties` with a schema is kept** when the object has no `properties` but does have `anyOf`, `oneOf`, `allOf`, `enum`, `const`, `items` without a type, or a `default` that implies the type. It used to be dropped ([#858](https://github.com/bcherny/json-schema-to-typescript/issues/858), follow-up to [#851](https://github.com/bcherny/json-schema-to-typescript/issues/851)).
- **`properties` on a type that isn't an object are ignored.** `{"type": "string", "properties": …}` is `string`, not the impossible `{…} & string` ([#851](https://github.com/bcherny/json-schema-to-typescript/issues/851)).
- **`extends` a type that an interface can't extend** gives `type B = A & {…}`. This used to generate invalid TypeScript for some types, such as unions and enums. Types that did work but aren't plain interfaces (`allOf`, arrays, an object `const`, an object `tsType`) change to this form too ([#854](https://github.com/bcherny/json-schema-to-typescript/issues/854)).

#### Arrays and tuples

**Tuples allow extra items unless the schema forbids them,** as the spec says. To keep a tuple closed, add `"additionalItems": false`.

```json
{"type": "array", "items": [{"type": "string"}, {"type": "number"}]}
```

```ts
// before
[] | [string] | [string, number]

// after
[] | [string] | [string, number, ...unknown[]]
```

With `maxItems`, the extra items are listed up to that number. A closed tuple is no longer padded with `unknown` up to `maxItems` ([#825](https://github.com/bcherny/json-schema-to-typescript/issues/825)).

- **`prefixItems` works.** This is how draft 2020-12 writes tuples. `{"prefixItems": [A, B], "items": false}` gives `[] | [A] | [A, B]`; it used to be ignored ([#816](https://github.com/bcherny/json-schema-to-typescript/issues/816), thanks to @TheoAnastasiadis in [#574](https://github.com/bcherny/json-schema-to-typescript/issues/574) and @isti115; closes [#543](https://github.com/bcherny/json-schema-to-typescript/issues/543)).
- **Arrays of short arrays have the right type:** `([] | [string])[]` instead of `[] | [string][]`, which rejected valid data. The same fix applies inside `allOf` ([#769](https://github.com/bcherny/json-schema-to-typescript/issues/769)).
- **`tsType` and `formatTypes` get parentheses where they need them.** Items with `"tsType": "() => void"` give `(() => void)[]`, not `() => void[]`. The same goes for `keyof X`, unions, and members of `anyOf`, `oneOf` and `allOf` ([#852](https://github.com/bcherny/json-schema-to-typescript/issues/852)).

#### Unions and intersections

- **A `type` next to `anyOf` or `oneOf` applies to each member** ([#774](https://github.com/bcherny/json-schema-to-typescript/issues/774), from [#710](https://github.com/bcherny/json-schema-to-typescript/issues/710); [#826](https://github.com/bcherny/json-schema-to-typescript/issues/826); fixes [#528](https://github.com/bcherny/json-schema-to-typescript/issues/528)):
  - Members without a type get it. `{"type": "string", "anyOf": [{"format": "hostname"}, {"format": "ipv6"}]}` is `string`, not `{[k: string]: unknown} & string`.
  - Members of another type are dropped, and members with a wider type are narrowed.
  - A list of types gives one union: `["object", "null"]` with `oneOf: [A, B]` gives `A | B`.
- **An object that combines its own properties with `allOf`, `anyOf` or `oneOf`** no longer repeats them once for each place that references it. A schema that lists itself in its `allOf` no longer gives `type A = A & {…}`. In recursive schemas, names like `Foo` and `Foo1` may swap ([#829](https://github.com/bcherny/json-schema-to-typescript/issues/829)).
- **`type` wins over `default`.** `{"type": "integer", "default": "30"}` is `number`, not `number & string` ([#772](https://github.com/bcherny/json-schema-to-typescript/issues/772), from [#715](https://github.com/bcherny/json-schema-to-typescript/issues/715), fixes [#434](https://github.com/bcherny/json-schema-to-typescript/issues/434)).
- **Unions inside unions are flattened:** `"a" | "b" | null` instead of `("a" | "b") | null`. The type is equivalent ([#847](https://github.com/bcherny/json-schema-to-typescript/issues/847)).

#### Names

- **A type whose `title` is a built-in name** (`Array`, `Map`, `Object`, `Promise`, `RegExp`, `Set`, `Symbol`) gets a number, such as `Symbol1`, so that it doesn't hide the built-in ([#874](https://github.com/bcherny/json-schema-to-typescript/issues/874), fixes [#386](https://github.com/bcherny/json-schema-to-typescript/issues/386)).
- **Enums in arrays are named after the property.** `roles` gives `RolesItems`, or a numbered name if that's taken, instead of `KeyNameFromDefinitionItems` ([#884](https://github.com/bcherny/json-schema-to-typescript/issues/884), [#910](https://github.com/bcherny/json-schema-to-typescript/issues/910)).
- **Enum member names that look like numbers get an underscore,** as in `_1 = 1`. An `enum` that contains `null`, a boolean, an object or an array is always a union. Both used to generate invalid TypeScript with `tsEnumNames` or `inferStringEnumKeysFromValues` ([#875](https://github.com/bcherny/json-schema-to-typescript/issues/875)).
- **A schema under a property named like a keyword** (`properties`, `required`, `enum`, `definitions`, `not`) is named like any other, and its draft 4 `id` counts. This can change the numbers in clashing names. An array with limits and a name of its own also keeps its tuple type inside another such array ([#850](https://github.com/bcherny/json-schema-to-typescript/issues/850)).
- **A schema without a name gives `export interface NoName {…}`** instead of an empty file. This happens with stdin, files named with only digits (`2024.json`) and `compile(schema, '')` ([#800](https://github.com/bcherny/json-schema-to-typescript/issues/800), [#719](https://github.com/bcherny/json-schema-to-typescript/issues/719), fixes [#391](https://github.com/bcherny/json-schema-to-typescript/issues/391)).
- **A schema that is just `true` or `false`** gives `export type Foo = unknown` or `never`, named after the file, instead of an empty file. `compile()` accepts booleans too ([#887](https://github.com/bcherny/json-schema-to-typescript/issues/887)).

#### Comments and formatting

These don't change any types, with one exception: two members of a union that each combine types (such as two `allOf`s) and differ only in their description are now both kept.

- Descriptions of `anyOf`, `oneOf` and `allOf` members are kept as comments ([#773](https://github.com/bcherny/json-schema-to-typescript/issues/773), from [#716](https://github.com/bcherny/json-schema-to-typescript/issues/716), fixes [#419](https://github.com/bcherny/json-schema-to-typescript/issues/419)), including on `const` and `enum` members ([#869](https://github.com/bcherny/json-schema-to-typescript/issues/869), replaces [#481](https://github.com/bcherny/json-schema-to-typescript/issues/481), fixes [#475](https://github.com/bcherny/json-schema-to-typescript/issues/475)).
- Descriptions with Windows line breaks (`\r\n`) give well-formed comments ([#853](https://github.com/bcherny/json-schema-to-typescript/issues/853)).
- `unreachableDefinitions` no longer adds "This interface was referenced by…" to every definition ([#848](https://github.com/bcherny/json-schema-to-typescript/issues/848), [#428](https://github.com/bcherny/json-schema-to-typescript/issues/428)).
- With `format: false`, the output is indented and readable. Use it for very large schemas: it is two to three times faster and takes about half the memory ([#846](https://github.com/bcherny/json-schema-to-typescript/issues/846)).

### New

- **Share types between files.** `--imports` in the CLI and `compileFiles()` in code compile several schemas together. Each output file imports the types it shares instead of declaring them again. This is experimental. See [how to use it](https://github.com/bcherny/json-schema-to-typescript/blob/master/docs/cli.md#share-types-between-files) ([#812](https://github.com/bcherny/json-schema-to-typescript/issues/812), closes [#258](https://github.com/bcherny/json-schema-to-typescript/issues/258)).
- **The CLI uses your Prettier config.** It formats the output with the closest `.prettierrc` or `prettier.config.js`. `--style.*` flags still win. A config that can't be loaded is an error ([#832](https://github.com/bcherny/json-schema-to-typescript/issues/832), continues [#729](https://github.com/bcherny/json-schema-to-typescript/issues/729) by @hafzism, closes [#217](https://github.com/bcherny/json-schema-to-typescript/issues/217)).
- **`compile()` accepts schemas typed as `JSONSchema6` or `JSONSchema7`,** as well as `JSONSchema4` ([#801](https://github.com/bcherny/json-schema-to-typescript/issues/801), [#720](https://github.com/bcherny/json-schema-to-typescript/issues/720), fixes [#359](https://github.com/bcherny/json-schema-to-typescript/issues/359)).
- **Six new options.** Without them, output doesn't change:

| Option | What it does |
|-|-|
| `formatTypes` | Sets the TypeScript type for a string `format`: `{'date-time': 'Date'}`, or `--formatTypes.date-time=Date` ([#792](https://github.com/bcherny/json-schema-to-typescript/issues/792), closes [#183](https://github.com/bcherny/json-schema-to-typescript/issues/183)) |
| `declarationStyle: 'type'` | Generates `type A = {…}` instead of `interface A {…}`. As part of this, a comment that followed a `}` on the same line now always starts its own line ([#793](https://github.com/bcherny/json-schema-to-typescript/issues/793), closes [#307](https://github.com/bcherny/json-schema-to-typescript/issues/307), [#653](https://github.com/bcherny/json-schema-to-typescript/issues/653)) |
| `readonly` | Makes every property, index signature, array and tuple `readonly` ([#796](https://github.com/bcherny/json-schema-to-typescript/issues/796), from [#647](https://github.com/bcherny/json-schema-to-typescript/issues/647) by @albertnahas, closes [#131](https://github.com/bcherny/json-schema-to-typescript/issues/131), [#627](https://github.com/bcherny/json-schema-to-typescript/issues/627)) |
| `readonlyKeyword` | Makes only what the schema marks as `readOnly: true` `readonly` ([#796](https://github.com/bcherny/json-schema-to-typescript/issues/796)) |
| `undefinedOptionalProperties` | Adds `\| undefined` to optional properties, for projects that use `exactOptionalPropertyTypes` ([#813](https://github.com/bcherny/json-schema-to-typescript/issues/813), from [#564](https://github.com/bcherny/json-schema-to-typescript/issues/564) by @rpnzl, closes [#604](https://github.com/bcherny/json-schema-to-typescript/issues/604)) |
| `removeOptionalIfDefaultExists` | Makes properties with a `default` required ([#780](https://github.com/bcherny/json-schema-to-typescript/issues/780), continues [#673](https://github.com/bcherny/json-schema-to-typescript/issues/673) by @sortA0329, fixes [#558](https://github.com/bcherny/json-schema-to-typescript/issues/558)) |

### Fixed

Schemas that used to crash:

- Some recursive schemas that combine types, such as json.schemastore.org/web-types: "Cannot read properties of undefined (reading 'push')" ([#770](https://github.com/bcherny/json-schema-to-typescript/issues/770), continues [#735](https://github.com/bcherny/json-schema-to-typescript/issues/735) by @Neal006, fixes [#649](https://github.com/bcherny/json-schema-to-typescript/issues/649)).
- A `$ref` to `true` or `false`: "WeakMap keys must be objects" ([#809](https://github.com/bcherny/json-schema-to-typescript/issues/809), [#726](https://github.com/bcherny/json-schema-to-typescript/issues/726), [#728](https://github.com/bcherny/json-schema-to-typescript/issues/728), fixes [#725](https://github.com/bcherny/json-schema-to-typescript/issues/725)).
- A `$ref` to another file whose root is itself a `$ref`: "Failed to resolve $ref" ([#870](https://github.com/bcherny/json-schema-to-typescript/issues/870), follow-up to [#741](https://github.com/bcherny/json-schema-to-typescript/issues/741)).
- A `$ref` in place of a whole `allOf`, `anyOf`, `oneOf` or `prefixItems` list: "arr.forEach is not a function" ([#888](https://github.com/bcherny/json-schema-to-typescript/issues/888), [#910](https://github.com/bcherny/json-schema-to-typescript/issues/910)).
- A property or definition named `hasOwnProperty` ([#850](https://github.com/bcherny/json-schema-to-typescript/issues/850)).
- An invalid `dependencies` that is a list ([#775](https://github.com/bcherny/json-schema-to-typescript/issues/775)).

`$ref`s that go in circles:

- A `$ref` that only leads back to itself gives an error that names it, instead of "Refs should have been resolved by the resolver!" ([#804](https://github.com/bcherny/json-schema-to-typescript/issues/804), [#722](https://github.com/bcherny/json-schema-to-typescript/issues/722), fixes [#76](https://github.com/bcherny/json-schema-to-typescript/issues/76), [#745](https://github.com/bcherny/json-schema-to-typescript/issues/745)).
- Some loops made it run for minutes and end with "Maximum call stack size exceeded". They now fail within seconds with a `ReferenceError` that names the path. The limit is 500 levels; for schemas that really are deeper, raise `$refOptions.dereference.maxDepth` ([#827](https://github.com/bcherny/json-schema-to-typescript/issues/827)).

Options and API:

- `unreachableDefinitions` works when the root schema isn't an object ([#778](https://github.com/bcherny/json-schema-to-typescript/issues/778), from [#714](https://github.com/bcherny/json-schema-to-typescript/issues/714), fixes [#439](https://github.com/bcherny/json-schema-to-typescript/issues/439)).
- `declareExternallyReferenced: false` leaves out type aliases too, not only interfaces ([#768](https://github.com/bcherny/json-schema-to-typescript/issues/768), continues [#734](https://github.com/bcherny/json-schema-to-typescript/issues/734) by @Neal006, fixes [#525](https://github.com/bcherny/json-schema-to-typescript/issues/525)).
- `compileFromFile(path)` without options finds relative `$ref`s next to the schema file, not in the working directory ([#799](https://github.com/bcherny/json-schema-to-typescript/issues/799), [#718](https://github.com/bcherny/json-schema-to-typescript/issues/718), fixes [#392](https://github.com/bcherny/json-schema-to-typescript/issues/392)).
- `compileFiles()` imports `.d.mts` and `.d.cts` files as `.mjs` and `.cjs`, and adds `.js` to paths without a TypeScript extension ([#879](https://github.com/bcherny/json-schema-to-typescript/issues/879)).
- A property named `deprecated` inside `if`, `then` or `else` no longer fails with "deprecated must be a boolean" ([#764](https://github.com/bcherny/json-schema-to-typescript/issues/764), continues [#739](https://github.com/bcherny/json-schema-to-typescript/issues/739) by @joyheroes, fixes [#626](https://github.com/bcherny/json-schema-to-typescript/issues/626)).

CLI:

- Mistakes in the arguments, options or schema print one line that says what to fix, not a stack trace. Syntax errors say where they are, and broken `$ref`s say which schema they are in ([#876](https://github.com/bcherny/json-schema-to-typescript/issues/876), [#882](https://github.com/bcherny/json-schema-to-typescript/issues/882), [#885](https://github.com/bcherny/json-schema-to-typescript/issues/885), [#910](https://github.com/bcherny/json-schema-to-typescript/issues/910)).
- `--inferStringEnumKeysFromValues=false` turns the option off instead of on ([#876](https://github.com/bcherny/json-schema-to-typescript/issues/876)).
- `--maxItems -1` means -1. It used to mean 1 and swallow the next argument ([#880](https://github.com/bcherny/json-schema-to-typescript/issues/880)).
- `--style.singleQuote false`, `--style.singleQuote=false` and `--no-style.singleQuote` all work ([#766](https://github.com/bcherny/json-schema-to-typescript/issues/766), continues [#709](https://github.com/bcherny/json-schema-to-typescript/issues/709) by @jackwalkerlabs, fixes [#199](https://github.com/bcherny/json-schema-to-typescript/issues/199)).
- Extra arguments are an error. An unquoted `json2ts -i *.json` could overwrite one of your schemas ([#802](https://github.com/bcherny/json-schema-to-typescript/issues/802), [#721](https://github.com/bcherny/json-schema-to-typescript/issues/721), fixes [#365](https://github.com/bcherny/json-schema-to-typescript/issues/365), [#505](https://github.com/bcherny/json-schema-to-typescript/issues/505)).
- `--help` says that results go to standard output if you don't give an output path ([#863](https://github.com/bcherny/json-schema-to-typescript/issues/863)).

### Faster

- Large schemas compile faster and in less memory. On our [benchmark](https://github.com/bcherny/json-schema-to-typescript/tree/master/bench), Azure's deployment template went from 8.5 s to 6.2 s and from 1.4 GB to 1.0 GB, and FHIR from 1.9 s to 1.5 s ([#807](https://github.com/bcherny/json-schema-to-typescript/issues/807), [#811](https://github.com/bcherny/json-schema-to-typescript/issues/811), [#814](https://github.com/bcherny/json-schema-to-typescript/issues/814), [#815](https://github.com/bcherny/json-schema-to-typescript/issues/815), [#818](https://github.com/bcherny/json-schema-to-typescript/issues/818), [#820](https://github.com/bcherny/json-schema-to-typescript/issues/820), [#822](https://github.com/bcherny/json-schema-to-typescript/issues/822), [#787](https://github.com/bcherny/json-schema-to-typescript/issues/787), [#786](https://github.com/bcherny/json-schema-to-typescript/issues/786), [#785](https://github.com/bcherny/json-schema-to-typescript/issues/785)). Declaring fewer copies ([#803](https://github.com/bcherny/json-schema-to-typescript/issues/803)) saves about another 17% on FHIR.
- With bun, very large schemas are much faster: AWS SAM's went from 30.6 s to 1.7 s, and FHIR from 0.8 s to 0.4 s. `Date`s, `RegExp`s and class instances in your schema are still copied, and functions still shared ([#871](https://github.com/bcherny/json-schema-to-typescript/issues/871)).

### Documentation and development

- The README lists which keywords of each JSON Schema draft are supported ([#828](https://github.com/bcherny/json-schema-to-typescript/issues/828), [#120](https://github.com/bcherny/json-schema-to-typescript/issues/120)) and shows how to pass `$refOptions` in the CLI ([#819](https://github.com/bcherny/json-schema-to-typescript/issues/819), settles [#632](https://github.com/bcherny/json-schema-to-typescript/issues/632) by @ndopj and [#631](https://github.com/bcherny/json-schema-to-typescript/issues/631)).
- Releases are published to npm from CI, with [provenance](https://docs.npmjs.com/generating-provenance-statements), and get a git tag and a GitHub release ([#794](https://github.com/bcherny/json-schema-to-typescript/issues/794), [#836](https://github.com/bcherny/json-schema-to-typescript/issues/836)).
- The repo uses bun instead of npm for development ([#762](https://github.com/bcherny/json-schema-to-typescript/issues/762), [#763](https://github.com/bcherny/json-schema-to-typescript/issues/763)), lints all of `src/` in CI ([#865](https://github.com/bcherny/json-schema-to-typescript/issues/865), [#868](https://github.com/bcherny/json-schema-to-typescript/issues/868)), and is built with TypeScript 7 ([#867](https://github.com/bcherny/json-schema-to-typescript/issues/867)). The published package still runs on Node.js.
- Bug reports and feature requests have forms ([#862](https://github.com/bcherny/json-schema-to-typescript/issues/862)).
- CI compiles real-world schemas and measures conformance with the official JSON Schema test suite ([#861](https://github.com/bcherny/json-schema-to-typescript/issues/861)). It also runs random schemas ([#830](https://github.com/bcherny/json-schema-to-typescript/issues/830)) and fails if one crashes or gets very slow ([#872](https://github.com/bcherny/json-schema-to-typescript/issues/872)).
- New tests cover empty `anyOf`, `oneOf` and `allOf` ([#817](https://github.com/bcherny/json-schema-to-typescript/issues/817), from [#634](https://github.com/bcherny/json-schema-to-typescript/issues/634) by @k-yle), a root `$ref` to a schema that contains a `$ref` ([#805](https://github.com/bcherny/json-schema-to-typescript/issues/805), from [#723](https://github.com/bcherny/json-schema-to-typescript/issues/723)), empty `enum`s ([#765](https://github.com/bcherny/json-schema-to-typescript/issues/765)), and `strictIndexSignatures` with one `patternProperties` entry ([#779](https://github.com/bcherny/json-schema-to-typescript/issues/779)).
- Internal cleanups don't change output ([#775](https://github.com/bcherny/json-schema-to-typescript/issues/775), [#795](https://github.com/bcherny/json-schema-to-typescript/issues/795), [#797](https://github.com/bcherny/json-schema-to-typescript/issues/797), [#821](https://github.com/bcherny/json-schema-to-typescript/issues/821), [#823](https://github.com/bcherny/json-schema-to-typescript/issues/823), [#824](https://github.com/bcherny/json-schema-to-typescript/issues/824), [#837](https://github.com/bcherny/json-schema-to-typescript/issues/837), [#849](https://github.com/bcherny/json-schema-to-typescript/issues/849), [#850](https://github.com/bcherny/json-schema-to-typescript/issues/850), [#864](https://github.com/bcherny/json-schema-to-typescript/issues/864)). The file `dist/src/applySchemaTyping.js` is gone from the package ([#821](https://github.com/bcherny/json-schema-to-typescript/issues/821)).

## 16.0.0

Several fixes in this version correct types that were wrong, so your output may change. Regenerate your types and read the diff.

### New

- OpenAPI 3.0's `nullable: true` gives `T | null`, including next to a `$ref` ([#755](https://github.com/bcherny/json-schema-to-typescript/issues/755), fixes [#410](https://github.com/bcherny/json-schema-to-typescript/issues/410)).
- `required: true` on a single property works, as in draft 3 and Swagger 2 ([#756](https://github.com/bcherny/json-schema-to-typescript/issues/756), fixes [#440](https://github.com/bcherny/json-schema-to-typescript/issues/440), [#6](https://github.com/bcherny/json-schema-to-typescript/issues/6)).
- `"$ref": "#name"` finds the schema with `"$id": "#name"`, as in draft 7. It used to crash ([#744](https://github.com/bcherny/json-schema-to-typescript/issues/744), fixes [#220](https://github.com/bcherny/json-schema-to-typescript/issues/220)).

### Types that may change

- Several `patternProperties`, or `patternProperties` with `additionalProperties: false`, give one index signature with a union of their types. They used to be dropped ([#754](https://github.com/bcherny/json-schema-to-typescript/issues/754), fixes [#160](https://github.com/bcherny/json-schema-to-typescript/issues/160), [#315](https://github.com/bcherny/json-schema-to-typescript/issues/315)).
- `allOf` members with only unsupported keywords, such as `if`/`then` or `not`, no longer add `{[k: string]: unknown}` ([#743](https://github.com/bcherny/json-schema-to-typescript/issues/743), fixes [#369](https://github.com/bcherny/json-schema-to-typescript/issues/369)).
- `properties` and `patternProperties` next to `oneOf`, `anyOf` or `allOf` in a nested schema are kept ([#708](https://github.com/bcherny/json-schema-to-typescript/issues/708), fixes [#630](https://github.com/bcherny/json-schema-to-typescript/issues/630)).
- Names with dots are no longer cut at the first dot: `#/definitions/v1.ManagedFieldsEntry` gives `V1ManagedFieldsEntry`, not `V1` ([#705](https://github.com/bcherny/json-schema-to-typescript/issues/705), fixes [#645](https://github.com/bcherny/json-schema-to-typescript/issues/645)).
- Nested arrays with `minItems` or `maxItems` become plain arrays when their tuples would get too big, instead of hanging or producing huge unions. The `maxItems` option sets the limit ([#703](https://github.com/bcherny/json-schema-to-typescript/issues/703), fixes [#690](https://github.com/bcherny/json-schema-to-typescript/issues/690)).
- `type: null` means the same as `type: "null"` ([#702](https://github.com/bcherny/json-schema-to-typescript/issues/702), fixes [#667](https://github.com/bcherny/json-schema-to-typescript/issues/667)).
- `unreachableDefinitions` works when `declareExternallyReferenced` is off ([#706](https://github.com/bcherny/json-schema-to-typescript/issues/706), fixes [#652](https://github.com/bcherny/json-schema-to-typescript/issues/652)).
- With `inferStringEnumKeysFromValues`, a `const` is a literal type again, not an enum with one member ([#701](https://github.com/bcherny/json-schema-to-typescript/issues/701), fixes [#666](https://github.com/bcherny/json-schema-to-typescript/issues/666)).
- `type: ["object", "null"]` with `properties` gives `A | null` at the root and in untitled definitions. It used to give `A & (A | null)`, which ruled out `null` ([#753](https://github.com/bcherny/json-schema-to-typescript/issues/753), replaces [#672](https://github.com/bcherny/json-schema-to-typescript/issues/672)).
- An empty schema in `allOf` no longer turns the whole type into `unknown` ([#752](https://github.com/bcherny/json-schema-to-typescript/issues/752), fixes [#654](https://github.com/bcherny/json-schema-to-typescript/issues/654)).
- The `description` of an array's `items` is kept, as `Items: …` in the array's comment ([#751](https://github.com/bcherny/json-schema-to-typescript/issues/751), fixes [#660](https://github.com/bcherny/json-schema-to-typescript/issues/660)).

### Fixed: crashes and invalid TypeScript

- A root `$ref` to a definition that is only a `$ref` ([#741](https://github.com/bcherny/json-schema-to-typescript/issues/741), fixes [#740](https://github.com/bcherny/json-schema-to-typescript/issues/740)), or that refers back to itself ([#741](https://github.com/bcherny/json-schema-to-typescript/issues/741), fixes [#132](https://github.com/bcherny/json-schema-to-typescript/issues/132), [#730](https://github.com/bcherny/json-schema-to-typescript/issues/730)), no longer crashes with "Refs should have been resolved by the resolver!". In the second case, the definition is still declared separately from the root type.
- Index signatures from `patternProperties` and `additionalProperties` include the types of the other properties, so TypeScript no longer reports TS2411 ([#704](https://github.com/bcherny/json-schema-to-typescript/issues/704), fixes [#671](https://github.com/bcherny/json-schema-to-typescript/issues/671)).
- `inferStringEnumKeysFromValues` generates valid enums for values that aren't strings, are empty, or start with a digit ([#694](https://github.com/bcherny/json-schema-to-typescript/issues/694), fixes [#657](https://github.com/bcherny/json-schema-to-typescript/issues/657)).
- `tsEnumNames` on a schema that has no name gives a union, not an enum without a name ([#693](https://github.com/bcherny/json-schema-to-typescript/issues/693), fixes [#691](https://github.com/bcherny/json-schema-to-typescript/issues/691)).
- Type names can't be empty or start with a digit ([#698](https://github.com/bcherny/json-schema-to-typescript/issues/698), fixes [#640](https://github.com/bcherny/json-schema-to-typescript/issues/640)).
- Recursive schemas without a name get one, instead of overflowing the stack. Other schemas don't change, except that an unnamed recursive union with a `{}` or `true` member is now declared as its own type ([#760](https://github.com/bcherny/json-schema-to-typescript/issues/760), fixes [#482](https://github.com/bcherny/json-schema-to-typescript/issues/482), [#614](https://github.com/bcherny/json-schema-to-typescript/issues/614)).

### CLI, speed and dependencies

- The CLI finds relative `$ref`s next to each schema file, not in the working directory. `--cwd` still wins ([#742](https://github.com/bcherny/json-schema-to-typescript/issues/742), fixes [#324](https://github.com/bcherny/json-schema-to-typescript/issues/324), [#680](https://github.com/bcherny/json-schema-to-typescript/issues/680)).
- Reading a schema from stdin no longer prints a `DEP0187` warning on Node.js 24 ([#750](https://github.com/bcherny/json-schema-to-typescript/issues/750)).
- Schemas with thousands of definitions compile much faster: CloudFormation's went from about 54 s to 3 s ([#759](https://github.com/bcherny/json-schema-to-typescript/issues/759)).
- Formatting large outputs is several times faster. To opt out, set `style.filepath` ([#758](https://github.com/bcherny/json-schema-to-typescript/issues/758)).
- Updated js-yaml from 4 to 5, with no change to how YAML files are read ([#689](https://github.com/bcherny/json-schema-to-typescript/issues/689)). Updated $RefParser to 11.9 and Prettier to 3.9, which keeps short unions on one line ([#686](https://github.com/bcherny/json-schema-to-typescript/issues/686)). Removed `is-glob` ([#643](https://github.com/bcherny/json-schema-to-typescript/issues/643)).

## 15.0.4

- Bugfix: Quote enum keys that contain special characters ([#648](https://github.com/bcherny/json-schema-to-typescript/issues/648)) ([18831cb](https://github.com/bcherny/json-schema-to-typescript/commit/18831cb))

## 15.0.1 - 15.0.3

- Dependency housekeeping, no change to generated output: removed mkdirp and an unused dependency, moved cli-color to devDependencies, switched CLI globbing to tinyglobby ([#617](https://github.com/bcherny/json-schema-to-typescript/issues/617), [#618](https://github.com/bcherny/json-schema-to-typescript/issues/618), [#625](https://github.com/bcherny/json-schema-to-typescript/issues/625), [#639](https://github.com/bcherny/json-schema-to-typescript/issues/639))

## 15.0.0

- Fixed bug where intersection schemas didn't generate complete types. Improved output readability for intersection types ([#603](https://github.com/bcherny/json-schema-to-typescript/issues/603)) ([62cc052](https://github.com/bcherny/json-schema-to-typescript/commit/62cc052))

## 14.1.0

- Added `inferStringEnumKeysFromValues` option ([#578](https://github.com/bcherny/json-schema-to-typescript/issues/578)) ([3e2e1e9](https://github.com/bcherny/json-schema-to-typescript/commit/3e2e1e9))

## 14.0.5

- Added .yaml support for CLI ([#598](https://github.com/bcherny/json-schema-to-typescript/issues/598)) ([b7fee29](https://github.com/bcherny/json-schema-to-typescript/commit/b7fee29))

## 14.0.2

- Added .yaml support ([#577](https://github.com/bcherny/json-schema-to-typescript/issues/577)) ([9ec0c70](https://github.com/bcherny/json-schema-to-typescript/commit/9ec0c70))

## 14.0.1

- Added `customName` option ([2f29f19](https://github.com/bcherny/json-schema-to-typescript/commit/2f29f19))

## 14.0.0

- Require Node v16+ ([967eb13](https://github.com/bcherny/json-schema-to-typescript/commit/967eb13))

## 13.1.0

- Feat: Add support for `deprecated` keyword ([f797848](https://github.com/bcherny/json-schema-to-typescript/commit/f797848))

## 13.0.1

- Bugfix: Boolean CLI flags were not respected ([#524](https://github.com/bcherny/json-schema-to-typescript/issues/524)) ([b13a6f2](https://github.com/bcherny/json-schema-to-typescript/commit/b13a6f2))

## 13.0.0

- Bugfix: Parse boolean schemas as schemas, rather than as literals ([#515](https://github.com/bcherny/json-schema-to-typescript/issues/515)) ([05b0103](https://github.com/bcherny/json-schema-to-typescript/commit/05b0103))
- Bugfix: Fix edge case where emitted names were corrupted when using `strictIndexSignature` ([#423](https://github.com/bcherny/json-schema-to-typescript/issues/423)) ([8f973d1](https://github.com/bcherny/json-schema-to-typescript/commit/8f973d1))

## 12.0.0

- Bugfix: Parse enums as literals, rather than as schemas ([#508](https://github.com/bcherny/json-schema-to-typescript/issues/508)) ([b73e1c7](https://github.com/bcherny/json-schema-to-typescript/commit/b73e1c7))

## 11.0.0

This is a major release with lots of bugfixes, some of which may change emitted types.

- Bugfix: Fix crash that may happen when emitting types for cyclical schemas ([#323](https://github.com/bcherny/json-schema-to-typescript/issues/323), [#376](https://github.com/bcherny/json-schema-to-typescript/issues/376)) ([2ca6e50](https://github.com/bcherny/json-schema-to-typescript/commit/2ca6e50))
- Bugfix: Fix tests on Windows, make snapshot ordering consistent ([8fa728e](https://github.com/bcherny/json-schema-to-typescript/commit/8fa728e))
- Bugfix: Make `compile()` non-mutating ([#370](https://github.com/bcherny/json-schema-to-typescript/issues/370), [#443](https://github.com/bcherny/json-schema-to-typescript/issues/443)) ([b78a616](https://github.com/bcherny/json-schema-to-typescript/commit/b78a616))
- Bugfix: Add maximum size heuristic for tuple types ([#438](https://github.com/bcherny/json-schema-to-typescript/issues/438)) ([a89ffe1](https://github.com/bcherny/json-schema-to-typescript/commit/a89ffe1))
- Bugfix: Improve performance & stability issue caused by JSON serialization ([#422](https://github.com/bcherny/json-schema-to-typescript/issues/422)) ([6fbcbc8](https://github.com/bcherny/json-schema-to-typescript/commit/6fbcbc8))
- Feat: Add support for `$id` ([#436](https://github.com/bcherny/json-schema-to-typescript/issues/436)) ([7aa353d](https://github.com/bcherny/json-schema-to-typescript/commit/7aa353d))
- Feat: Add support for specifying a default for `additionalProperties` ([#335](https://github.com/bcherny/json-schema-to-typescript/issues/335)) ([59747b1](https://github.com/bcherny/json-schema-to-typescript/commit/59747b1))
- Cleanup: Drop support for Node 10 ([966cca5](https://github.com/bcherny/json-schema-to-typescript/commit/966cca5))

## 10.1.0

- Feat: Add support for JSON Schema `const` and `$defs` keywords ([#263](https://github.com/bcherny/json-schema-to-typescript/issues/263)) ([ec78099](https://github.com/bcherny/json-schema-to-typescript/commit/ec78099))

## 10.0.0

Lots of bugfixes, some of which may be breaking changes.

- Bugfix: Correctly generate intersection types when a schema combines multiple JSON Schema directives (eg. `properties` and `allOf`) ([#157](https://github.com/bcherny/json-schema-to-typescript/issues/157), [#243](https://github.com/bcherny/json-schema-to-typescript/issues/243), [#256](https://github.com/bcherny/json-schema-to-typescript/issues/256), [#314](https://github.com/bcherny/json-schema-to-typescript/issues/314)) ([4aabd23](https://github.com/bcherny/json-schema-to-typescript/commit/4aabd23))
- Bugfix: Referenced schemas are now correctly normalized, improving emitted type declarations for some kinds of referenced schemas with properties using `minItems` or `maxItems` ([3a45990](https://github.com/bcherny/json-schema-to-typescript/commit/3a45990))
- Bugfix: Fix bugs where complex unions were partially emitted in some cases ([#277](https://github.com/bcherny/json-schema-to-typescript/issues/277), [#320](https://github.com/bcherny/json-schema-to-typescript/issues/320), [#326](https://github.com/bcherny/json-schema-to-typescript/issues/326), [#327](https://github.com/bcherny/json-schema-to-typescript/issues/327)) ([800c076](https://github.com/bcherny/json-schema-to-typescript/commit/800c076), [1ec105d](https://github.com/bcherny/json-schema-to-typescript/commit/1ec105d))
- Bugfix: Fixed an issue where enum names were sometimes incorrectly generated ([#339](https://github.com/bcherny/json-schema-to-typescript/issues/339)) ([828cc05](https://github.com/bcherny/json-schema-to-typescript/commit/828cc05))
- Bugfix: Fixed an issue where union member names and comments were incorrect or omitted in some cases ([#329](https://github.com/bcherny/json-schema-to-typescript/issues/329)) ([e038017](https://github.com/bcherny/json-schema-to-typescript/commit/e038017))
- Bugfix: Fixed an issue where base types were not deduped before emission when using `extends` ([#322](https://github.com/bcherny/json-schema-to-typescript/issues/322)) ([2b406f9](https://github.com/bcherny/json-schema-to-typescript/commit/2b406f9))
- Perf: Significant performance improvements ([47036f5](https://github.com/bcherny/json-schema-to-typescript/commit/47036f5), [ba4aa65](https://github.com/bcherny/json-schema-to-typescript/commit/ba4aa65))

## 9.1.0

- Bugfix: Improve deduping logic for `anyOf` ([#273](https://github.com/bcherny/json-schema-to-typescript/issues/273)) ([d88a514](https://github.com/bcherny/json-schema-to-typescript/commit/d88a514))
- Bugfix: Multiple fixes for CLI ([8f3f101](https://github.com/bcherny/json-schema-to-typescript/commit/8f3f101))
- Perf: Improve normalizer performance ([#286](https://github.com/bcherny/json-schema-to-typescript/issues/286)) ([d0ad44b](https://github.com/bcherny/json-schema-to-typescript/commit/d0ad44b))

## 9.0.0

This release brings improved typesafety, thorough testing of all supported Node.js versions and operating systems on CI, and bugfixes.

- Feat: Emit `unknown` instead of `any` by default ([105d239](https://github.com/bcherny/json-schema-to-typescript/commit/105d239))
- Feat: Add `unknownAny` CLI option ([#281](https://github.com/bcherny/json-schema-to-typescript/issues/281)) ([8f0b1bc](https://github.com/bcherny/json-schema-to-typescript/commit/8f0b1bc))
- Bugfix: Fix generated type names to increment counters, instead of appending when we're unable to infer a type's name ([375dfd2](https://github.com/bcherny/json-schema-to-typescript/commit/375dfd2))
- Drop support for Node.js <10 ([7f52f98](https://github.com/bcherny/json-schema-to-typescript/commit/7f52f98))

## 8.2.0

- Feat: Add support for directories and globs as inputs ([#238](https://github.com/bcherny/json-schema-to-typescript/issues/238)) ([a0257d8](https://github.com/bcherny/json-schema-to-typescript/commit/a0257d8))

## 8.1.0

- Feat: Add `ignoreMinAndMaxItems` CLI option, defaulting to false ([#274](https://github.com/bcherny/json-schema-to-typescript/issues/274)) ([1d24618](https://github.com/bcherny/json-schema-to-typescript/commit/1d24618))

## 8.0.0

- Bugfix: Improve generated output when mixing nulls and unions ([#261](https://github.com/bcherny/json-schema-to-typescript/issues/261)) ([e144890](https://github.com/bcherny/json-schema-to-typescript/commit/e144890))

## 7.1.0

- Feat: Add `strictIndexSignatures` CLI option, defaulting to false ([#252](https://github.com/bcherny/json-schema-to-typescript/issues/252)) ([ddbd627](https://github.com/bcherny/json-schema-to-typescript/commit/ddbd627))

## 7.0.0

- Feat: Add support for `additionalItems` for tuple types ([b9c4bcb](https://github.com/bcherny/json-schema-to-typescript/commit/b9c4bcb))
- Feat: Add support for `minItems` and `maxItems` ([c5f4f03](https://github.com/bcherny/json-schema-to-typescript/commit/c5f4f03))

## 6.1.0

- Feat: Add `@tslint` directive to disable linting for generated files by default ([#192](https://github.com/bcherny/json-schema-to-typescript/issues/192)) ([57f759f](https://github.com/bcherny/json-schema-to-typescript/commit/57f759f))

## 6.0.0

- Bugfix: Improve generated type & interface names to take input casing into account ([#159](https://github.com/bcherny/json-schema-to-typescript/issues/159)) ([b7737b7](https://github.com/bcherny/json-schema-to-typescript/commit/b7737b7))

## 5.7.0

- Feat: Add `tsType` schema extension to allow custom TypeScript types ([#168](https://github.com/bcherny/json-schema-to-typescript/issues/168)) ([f1f4030](https://github.com/bcherny/json-schema-to-typescript/commit/f1f4030))
- Feat: Add support for passing custom options when resolving `$ref`s ([#180](https://github.com/bcherny/json-schema-to-typescript/issues/180)) ([8599262](https://github.com/bcherny/json-schema-to-typescript/commit/8599262))
- Feat: Improve error output for certain kinds of errors ([#188](https://github.com/bcherny/json-schema-to-typescript/issues/188)) ([25ef03b](https://github.com/bcherny/json-schema-to-typescript/commit/25ef03b))

## 5.6.0

- Feat: Add declarations for tuple types ([#184](https://github.com/bcherny/json-schema-to-typescript/issues/184)) ([923dbfc](https://github.com/bcherny/json-schema-to-typescript/commit/923dbfc))

## 5.4.0

- Feat: Add partial support for `patternProperties` ([fc8540f](https://github.com/bcherny/json-schema-to-typescript/commit/fc8540f))
- Feat: Add declarations for enums referenced by arrays ([#146](https://github.com/bcherny/json-schema-to-typescript/issues/146)) ([9167902](https://github.com/bcherny/json-schema-to-typescript/commit/9167902))

## 5.3.0

- Feat: Add support for passing options in CLI ([83e4a29](https://github.com/bcherny/json-schema-to-typescript/commit/83e4a29))

## 5.2.0

- Feat: Add support for generating typings from `definitions` that are not directly referenced by a schema ([#133](https://github.com/bcherny/json-schema-to-typescript/issues/133)) ([9187237](https://github.com/bcherny/json-schema-to-typescript/commit/9187237))
- Feat: Add support for generating typings from `patternProperties` ([#124](https://github.com/bcherny/json-schema-to-typescript/issues/124)) ([7d864b9](https://github.com/bcherny/json-schema-to-typescript/commit/7d864b9))

## 5.0.0

- Feat: Use [Prettier](https://prettier.io) for code formatting ([#118](https://github.com/bcherny/json-schema-to-typescript/issues/118)) ([f59a837](https://github.com/bcherny/json-schema-to-typescript/commit/f59a837))
- Tests: Use [Ava Snapshot testing](https://github.com/avajs/ava#snapshot-testing) for testing output ([#45](https://github.com/bcherny/json-schema-to-typescript/issues/45)) ([43484fc](https://github.com/bcherny/json-schema-to-typescript/commit/43484fc))
