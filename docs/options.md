# Options

You don't have to set any of these. Pass them as flags on the [command line](cli.md#options), in a [config file](cli.md#config-file), or as the last argument in [code](api.md).

| key | type | default | description |
|-|-|-|-|
| additionalProperties | boolean | `true`, or `false` for [OpenAPI](openapi.md) | Whether objects can have properties that the schema doesn't list, if the schema doesn't say. `true` adds `[k: string]: unknown` to the type. `false` only does so for schemas that name no properties, such as `{"type": "object"}`, and for those where only an `if`, `then`, `else` or `dependentSchemas` names some property |
| bannerComment | string | a note not to edit the file, and `/* eslint-disable */` | The comment at the top of each file. On the command line, it can also be the path of a file that has it: `--bannerComment ./banner.txt` |
| customName | `(schema, keyNameFromDefinition) => string \| undefined` | `undefined` | Returns the name for a type, or `undefined` for the usual name. `keyNameFromDefinition` is the schema's key in `definitions` (for a TypeScript enum elsewhere, the property's name), if it has one |
| cwd | string | `process.cwd()`, or the input file's directory | The directory where the paths in a [`$ref`](https://json-schema.org/understanding-json-schema/structuring) start. For `compileFiles`, `filename` and `outputPath` start there too |
| declarationStyle | `'interface' \| 'type'` | `'interface'`, or `'type'` for [OpenAPI](openapi.md) | Write objects as `interface B extends A {…}` or as `type B = A & {…}` |
| declareExternallyReferenced | boolean | `true` | Include types from other files that the schema refers to. With `false`, import them yourself, for example in `bannerComment` |
| enableConstEnums | boolean | `true` | Write TypeScript enums as [`const enum`](https://www.typescriptlang.org/docs/handbook/enums.html#const-enums) |
| exportSchema | `boolean \| 'ajv'` | `false` | Also export the schema, as a constant: `PersonSchema` for the type `Person`. With `'ajv'`, it has the type that [Ajv](cli.md#check-data-while-your-program-runs) needs. With `validators`, `Person` works as [a tool for an AI model](validators.md#tools-for-ai-models). The output has to be a `.ts` file, not `.d.ts` |
| formatTypes | `Record<string, string>` | `{}` | The TypeScript type for strings with a certain [`format`](https://json-schema.org/understanding-json-schema/reference/string#format). For example, `{'date-time': 'Date'}` (on the command line: `--formatTypes.date-time=Date`). A `tsType`, `enum` or `const` in the schema wins over this |
| ignoreMinAndMaxItems | boolean | `false` | Write lists as `T[]`, and not as `[T, ...T[]]` for `minItems: 1`. If the schema has a type for each item (`items: [A, B]`), `minItems` still counts, and so does a `maxItems` that allows no more items than that |
| inferStringEnumKeysFromValues | boolean | `false` | Write an `enum` of strings as a TypeScript enum, with the values as its keys |
| maxItems | number | `20` | A list with `maxItems: 2` becomes `[] \| [T] \| [T, T]`. This option limits how many lengths the type spells out like that. For a list inside a list, the numbers multiply. Above the limit, `json2ts` ignores `maxItems`. With `-1`, it always does |
| readonly | boolean | `false` | Make all properties and arrays `readonly` |
| readonlyKeyword | boolean | `false` | Make properties and arrays `readonly` where the schema has [`readOnly: true`](https://json-schema.org/draft-07/json-schema-validation#rfc.section.10.3) |
| removeOptionalIfDefaultExists | boolean | `false` | Make properties that have a `default` required |
| strictIndexSignatures | boolean | `false` | Add `\| undefined` to the type of properties that the schema doesn't list: `[k: string]: T \| undefined` |
| style | object | `{bracketSpacing: false, printWidth: 120, semi: true, singleQuote: false, tabWidth: 2, trailingComma: 'none', useTabs: false}` | The format of the output. These options work as in [Prettier](https://prettier.io/docs/options). So do `endOfLine`, `objectWrap` and `quoteProps`. Others have no effect |
| undefinedOptionalProperties | boolean | `false` | Add `\| undefined` to optional properties, for projects with [`exactOptionalPropertyTypes`](https://www.typescriptlang.org/tsconfig#exactOptionalPropertyTypes) |
| unknownAny | boolean | `true` | Write `unknown` instead of `any` where possible |
| unreachableDefinitions | boolean | `true` | Also write types for the `definitions` and `$defs` that nothing in the schema uses. If you don't set the option, `json2ts` leaves out those with a mistake, those whose name you import in the `bannerComment`, and those that TypeScript would refuse. With `true`, a mistake is an error |
| validateFormats | boolean | depends on the schema | Whether validators check the `format` of a string, such as `date`. See [Formats](validators.md#formats) |
| validators | boolean | `false` | Also generate functions that check data, such as `Person.parse(data)`. See [Validators](validators.md) |
| $refOptions | object | `{}` | How to read other files and URLs that a schema refers to. See [below](#refs-to-other-files) |

## Large schemas

If a schema takes long or runs out of memory, look for lists with `maxItems`. For `maxItems: 20`, the type spells out 21 lengths. Lower the option `maxItems`, or set `ignoreMinAndMaxItems`. You can also give Node.js more memory:

```sh
NODE_OPTIONS=--max-old-space-size=8192 npx json2ts -i foo.json -o foo.d.ts --maxItems 5
```

## `$ref`s to other files

A schema can use another one with `$ref`: `{"$ref": "address.json"}`. That can be a JSON or YAML file, or a URL. `$refOptions` changes how `json2ts` reads them:

```js
await compileFromFile('order.json', {
  $refOptions: {
    resolve: {
      http: {timeout: 5000}, // or `false`, to never download anything
      // your own function, for {"$ref": "db://address"}
      db: {order: 1, canRead: /^db:/, read: ({url}) => loadSchema(url)},
    },
  },
})
```

| Key | Description |
|-|-|
| resolve.external | `false` makes any `$ref` to another file or a URL an error |
| resolve.file, resolve.http | `false` makes a `$ref` to a file, or to a URL, an error. For `http`, you can also set `timeout` (default: 60,000 ms), `redirects` (5), `maxContentLength` (50 MB), `headers` and [`safeUrlResolver`](#refs-to-localhost). The `headers` go to every site that the schema names in a `$ref` or `$id`, so send a token with your own `read` function instead. One schema can download up to 10,000 files |
| resolve.&lt;name> | Your own way to read files. `canRead` says which ones: a function, a regular expression for the URL, or a list of extensions (`['.ini']`). `read` returns text, bytes or an object, or a promise for one, and `undefined` if there is no such file. `json2ts` tries the lowest `order` first (`file` has 100, `http` 200), and the next one if that throws |
| parse.&lt;name> | Your own way to turn a file's text into a schema, with `canParse` and `parse({url, extension, data})`. The `order` of `json` is 100, of `yaml` 200, and of `text` 300 |
| dereference.circular | `false` makes a schema that refers to itself an error |
| dereference.externalReferenceResolution | With `'root'`, paths start from the working directory instead of the file that the `$ref` is in |
| dereference.maxDepth | How many levels deep a schema can go. The default is 500 |

### `$ref`s to localhost

For security, URLs on localhost, in private networks, or with names or ports such as `*.internal` and `:8080` give the error `… is in a private network`. The URL that you pass as the input can be any of these. If you trust your schemas, allow them in `$ref`s and redirects too:

```js
await compileFromFile('foo.json', {
  $refOptions: {resolve: {http: {safeUrlResolver: false}}},
})
```
