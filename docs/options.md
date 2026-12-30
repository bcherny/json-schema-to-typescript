# Options

All options are optional. Pass them as the last argument in [code](api.md), as flags on the [command line](cli.md#options), or in a [config file](cli.md#config-file).

| key | type | default | description |
|-|-|-|-|
| additionalProperties | boolean | `true`, or `false` for [OpenAPI](openapi.md) | Value of `additionalProperties` for schemas that don't set it. When `true`, objects get an index signature: `[k: string]: unknown`. When `false`, only objects that say nothing about their keys do, such as a plain `{"type": "object"}` |
| bannerComment | string | a note that the file is generated, and `/* eslint-disable */` | Comment at the top of each file |
| customName | `(schema, keyNameFromDefinition) => string \| undefined` | `undefined` | Returns the type name for a schema, or `undefined` to use the default. `keyNameFromDefinition` is the schema's key under `definitions` (for a TypeScript enum elsewhere, its property name). It can be missing, so fall back to `schema.$id` or `schema.title` |
| cwd | string | `process.cwd()`, or the input file's directory | Directory that relative [`$ref`](https://json-schema.org/understanding-json-schema/structuring)s resolve from. For `compileFiles`: the directory that `filename` and `outputPath` are relative to |
| declarationStyle | `'interface' \| 'type'` | `'interface'` | Declare objects as `interface B extends A {…}` or as `type B = A & {…}` |
| declareExternallyReferenced | boolean | `true` | Declare types that come from other files too. With `false`, you provide them, for example by importing them in `bannerComment`. Compile those files with `unreachableDefinitions: true`, so that their output has every type |
| enableConstEnums | boolean | `true` | Declare enums as [`const enum`](https://www.typescriptlang.org/docs/handbook/enums.html#const-enums) |
| exportSchema | `boolean \| 'ajv'` | `false` | Export the schema too, as a constant: `PersonSchema` for the type `Person`. With `'ajv'`, [Ajv knows its type](cli.md#check-data-while-your-program-runs). Needs a `.ts` output, not `.d.ts` |
| formatTypes | `Record<string, string>` | `{}` | TypeScript type to use for each string [`format`](https://json-schema.org/understanding-json-schema/reference/string#format). For example, `{'date-time': 'Date'}` (CLI: `--formatTypes.date-time=Date`). Others stay `string`. `tsType`, `enum` and `const` win over it |
| ignoreMinAndMaxItems | boolean | `false` | Ignore `minItems` and `maxItems`, so that arrays with bounds don't become tuples. A schema that is already a tuple (`items: [A, B]`) keeps its `minItems` |
| inferStringEnumKeysFromValues | boolean | `false` | Turn string `enum`s into TypeScript enums whose keys are their values, instead of unions |
| maxItems | number | `20` | Most tuples to list for an array with `maxItems`, in a union like `[T] \| [T, T] \| …`. If it would take more, `maxItems` is ignored. `-1` always ignores it |
| readonly | boolean | `false` | Make every property, index signature, array and tuple `readonly` |
| readonlyKeyword | boolean | `false` | Make properties, arrays and tuples `readonly` where the schema says [`readOnly: true`](https://json-schema.org/draft-07/json-schema-validation#rfc.section.10.3) |
| removeOptionalIfDefaultExists | boolean | `false` | Make properties that have a `default` required |
| strictIndexSignatures | boolean | `false` | Add `\| undefined` to index signatures |
| style | object | `{bracketSpacing: false, printWidth: 120, semi: true, singleQuote: false, tabWidth: 2, trailingComma: 'none', useTabs: false}` | How to lay out the output. These [Prettier options](https://prettier.io/docs/options) work as they do there, and so do `endOfLine`, `objectWrap` and `quoteProps`. Others have no effect |
| undefinedOptionalProperties | boolean | `false` | Add `\| undefined` to optional properties, for projects that use [`exactOptionalPropertyTypes`](https://www.typescriptlang.org/tsconfig#exactOptionalPropertyTypes) |
| unknownAny | boolean | `true` | Use `unknown` instead of `any` where possible |
| unreachableDefinitions | boolean | `false` | Also declare `definitions` and `$defs` that nothing references |
| validateFormats | boolean | up to `$schema` | With `validators`: whether they check a `format`, such as `date`. By default, they do unless `$schema` is draft 2019-09 or later, or it is an OpenAPI document. See [Formats](validators.md#formats) |
| validators | boolean | `false` | Also generate code that checks data, such as `Person.parse(data)`. Experimental: see [Validators](validators.md) |
| $refOptions | object | `{}` | How to read the files and URLs that `$ref`s lead to. See [below](#refs-to-other-files) |

## Large schemas

If compiling is slow or runs out of memory, look for arrays with `maxItems`: one with `maxItems: 20` becomes a union of 21 tuples. Lower the `maxItems` option, or set `ignoreMinAndMaxItems`. You can also give Node.js more memory:

```sh
NODE_OPTIONS=--max-old-space-size=8192 npx json2ts -i foo.json -o foo.d.ts --maxItems 5
```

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
| resolve.file, resolve.http | `false` refuses files or URLs. `http` also takes `headers` (sent to every site that a `$ref` or the `$id` around it names, so a token belongs in a resolver of your own), `timeout` (60,000 ms), `redirects` (5), `maxContentLength` (50 MB) and [`safeUrlResolver`](#refs-to-localhost). A schema can download up to 10,000 files |
| resolve.&lt;name> | Your own way to read files. `canRead` is a function, a pattern for the URL, or a list of extensions (`['.ini']`). `read` returns text, bytes or an object, or a promise, and `undefined` if there is no such file. The lowest `order` goes first (`file` has 100, `http` 200), and the next one if it throws |
| parse.&lt;name> | Your own way to parse files, with `canParse` and `parse({url, extension, data})`. `json` has the order 100, `yaml` 200, `text` 300 |
| dereference.circular | `false` refuses schemas that refer back to themselves |
| dereference.externalReferenceResolution | `'root'` makes `$ref`s to files relative to the working directory |
| dereference.maxDepth | How deep schemas can nest (500) |

### `$ref`s to localhost

For security, HTTP `$ref`s to localhost, private networks and internal hosts or ports (such as `*.internal` or `:8080`) fail with `… is in a private network`. If you trust your schemas, allow them:

```js
await compileFromFile('foo.json', {
  $refOptions: {resolve: {http: {safeUrlResolver: false}}},
})
```
