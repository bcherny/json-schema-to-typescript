# JSON Schema support

## What keywords become

| JSON Schema | TypeScript |
|-|-|
| `type: "object"` | `interface`. See [Type names](#type-names) |
| `type: "string"`, `"number"`, `"integer"`, `"boolean"`, `"null"` | `string`, `number`, `number`, `boolean`, `null` |
| `type: ["string", "null"]` | `string \| null` |
| `enum: ["a", 1]`, `const: "a"` | `"a" \| 1`, `"a"` (or a TypeScript `enum`, see [`tsEnumNames`](#choose-the-type-yourself)) |
| `anyOf: [{enum: ["a"]}, {type: "string"}]` | `"a" \| (string & {})`: any string, but your editor suggests `"a"`. In [OpenAPI](openapi.md) files: `"a" \| string` |
| `required` | a property without `?` |
| `additionalProperties` | `[k: string]: T`, a type for all other properties |
| `patternProperties` | a type for the properties whose names match: ``[k: `x-${string}`]: T`` for `^x-`. TypeScript can't express some patterns, such as `^[a-z]+$`. The type then allows more names, and a comment shows the pattern |
| `items: {…}` | `T[]` |
| `not: {required: ["a", "b"]}` | `{a?: never} \| {b?: never}`: not both |
| `not: {type: "null"}` | the `type` next to it, without `null` |
| `not: {enum: ["a"]}` | the `enum` next to it, without `"a"` |
| `not: {}` | `never` |
| `minItems`, `maxItems` | `[T] \| [T, T]` |
| `items: [A, B]` or `prefixItems: [A, B]` | `[] \| [A] \| [A, B, ...unknown[]]`. To allow no more items, add `additionalItems: false` (with `prefixItems`: `items: false`) |
| `allOf` | `A & B` |
| `anyOf`, `oneOf` | `A \| B`. If one of them doesn't allow a property of the other, it says so: `{path: string; git?: never} \| {git: string; path?: never}` |
| `$ref` | the type of the schema that it points to, in the same file, another file or at a URL |
| [`extends`](https://github.com/json-schema/json-schema/wiki/Extends/014e3cd8692250baad70c361dd81f6119ad0f696) (draft 3) | `interface B extends A`. If `A` and `B` have different types for a property: `type B = A & {…}` |
| `description`, `deprecated` | a comment, with `@deprecated` |
| `default` | `@default 18` in the property's comment. Not if it is longer than 100 characters |

## Type names

A type gets its name from the first of these that the schema has:

1. its `title`
2. its `$id`
3. its key in `definitions` or `$defs`
4. the name of its file

To choose the names yourself, use the option [`customName`](options.md).

If the `$id` is a URL, its last part is the name: `https://example.com/order.json` gives `Order`, or `HttpsExampleComOrderJson` if another type is `Order`. The main schema of a file gets the name of the file instead, or the name that you pass to `compile()`.

Identical schemas with the same title become one type. If they are different, their names say where they are, as below. (A schema in `definitions` keeps its name if something uses it unchanged.)

```json
{
  "title": "Config",
  "properties": {
    "home": {"title": "Address", "properties": {"street": {"type": "string"}}},
    "server": {"title": "Address", "properties": {"host": {"type": "string"}}}
  },
  "additionalProperties": false
}
```

```ts
export interface Config {
  home?: HomeAddress;
  server?: ServerAddress;
}
```

If a list with `minItems` or `maxItems` would repeat a long type, the items get their own, such as `PersonFriendsItem`. To choose the name, give the items a `title`.

The title of a simple type, such as `string`, `string | null` or `number[]`, becomes a comment. To get a type with a name, put the schema in `definitions`.

## Choose the type yourself

To use your own type for a schema, write it as `tsType`:

```json
{"type": "string", "tsType": "Date"}
```

If the type is from a package or another file, import it in the `tsType`:

```json
{"tsType": "import('@nestjs/common').StreamableFile"}
```

With the options `validators` or `exportSchema`, you can only use [simple types](validators.md#schemas-that-you-didnt-write).

To get a TypeScript enum, give each value of an `enum` a name with `tsEnumNames`:

```json
{"title": "Level", "enum": [1, 2], "tsEnumNames": ["Low", "High"]}
```

```ts
export const enum Level {
  Low = 1,
  High = 2
}
```

- Write the output to a `.ts` file, such as `-o level.ts`. With a `.d.ts` file, bundlers such as esbuild can't build code that uses `Level.High`.
- This only works for strings and numbers. With other values, you get a union.

## Newer drafts

JSON Schema calls its versions drafts. These keywords are newer than draft 4. They work whatever version `$schema` says.

| Keyword | Since | What it does |
|-|-|-|
| `true` or `false` as a schema | draft 6 | `unknown` or `never` |
| `propertyNames` | draft 6 | If it lists names, with `enum` or `const`, or an `anyOf` or `oneOf` of those, the object can only have those properties, and they are optional. `json2ts` [ignores](https://github.com/bcherny/json-schema-to-typescript/issues/337) other rules for names |
| `$id`, `$anchor` | draft 6, 2019-09 | A name that a `$ref` can point to. If no `$id` matches, the `$ref` is a path from the file that it is in. If there is no such file, and the `$id` around it is an HTTP URL, `json2ts` downloads it from there |
| `readOnly` | draft 7 | A `readonly` property, if you set the option [`readonlyKeyword`](options.md) |
| `$defs` | 2019-09 | Same as `definitions` |
| `$ref` next to other keywords | 2019-09 | Both apply. Keywords that add something, such as `properties` or `required`, give `Foo & {…}`. Keywords that change something, such as `type`, `enum` or `additionalProperties`, give a changed copy of `Foo`, which may have its own name |
| `unevaluatedProperties`, `unevaluatedItems` | 2019-09 | Like `additionalProperties` and `additionalItems`. If another keyword may allow more properties or items, the type allows any |
| `dependentRequired` | 2019-09 | If there is a `card`, there must be an `address`: `{card?: never} \| {address: string}`. `json2ts` ignores them if a schema has more than five. Lists of names in `dependencies`, from draft 4, work the same way |
| `dependentSchemas` | 2019-09 | `{"card": {…}}` means the same as `if` there is a `card`, `then` `{…}`, and `json2ts` uses the same parts of it. The `card` has to be in `properties`. Schemas in `dependencies`, from draft 4, work the same way |
| `if`, `then`, `else` | draft 7 | One type for each value of the property that the `if` tests: `{by: 'email'; to: string} \| {by: 'post'}`. The schema has to list those values, for example in an `enum`. Otherwise, only whether the property is there counts. From `then` and `else`, `json2ts` uses which properties they require or forbid, `additionalProperties: false` (not with the option `unknownAny: false`), and types for properties that have none elsewhere |
| `$dynamicRef`, `$recursiveRef` | 2020-12, 2019-09 | The matching `$dynamicAnchor` or `$recursiveAnchor` in the schema that you compile, or else the only one there is. `unknown` if there are several |

## Not supported

`json2ts` ignores these keywords for now: [`examples`](https://github.com/bcherny/json-schema-to-typescript/issues/237) and `$vocabulary`.

It ignores these because a TypeScript type can't express them. To check most of them while your program runs, use [validators](validators.md) or [Ajv](cli.md#check-data-while-your-program-runs):

- Numbers: `minimum`, `maximum`, `exclusiveMinimum`, `exclusiveMaximum`, `multipleOf`, `divisibleBy`
- Strings: `pattern`, `minLength`, `maxLength`, `contentMediaType`, `contentEncoding`, `contentSchema`, and `format` (unless you set the option [`formatTypes`](options.md))
- Arrays: `uniqueItems`, `contains`, `minContains`, `maxContains`
- Objects: `maxProperties`, `writeOnly`, and `minProperties` (unless it makes every property required)
- Combinations: `disallow`, and most uses of `not`. For `oneOf`, exactly one of the schemas has to match. The type only says so if they have different properties
