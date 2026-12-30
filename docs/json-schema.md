# JSON Schema support

## What keywords become

| JSON Schema | TypeScript |
|-|-|
| `type: "object"` | `interface`. See [Type names](#type-names) |
| `type: "string"`, `"number"`, `"integer"`, `"boolean"`, `"null"` | `string`, `number`, `number`, `boolean`, `null` |
| `type: ["string", "null"]` | `string \| null` |
| `enum: ["a", 1]`, `const: "a"` | `"a" \| 1`, `"a"` (or a TypeScript `enum`, see [`tsEnumNames`](#choose-the-type-yourself)) |
| `anyOf: [{enum: ["a"]}, {type: "string"}]` | `"a" \| (string & {})`: any string, and editors suggest `"a"` |
| `required` | a property without `?` |
| `additionalProperties` | an index signature: `[k: string]: T` |
| `patternProperties` | an index signature for the keys that match: ``[k: `x-${string}`]: T`` for `^x-`. For patterns that TypeScript can't express, such as `^[a-z]+$`, it allows more keys, and a comment has the pattern |
| `items: {…}` | `T[]` |
| `not: {required: ["a", "b"]}` | a union: `{a?: never} \| {b?: never}` |
| `not: {type: "null"}` | leaves `null` out of the `type` next to it |
| `not: {enum: ["a"]}` | leaves `"a"` out of the `enum` next to it |
| `not: {}` | `never` |
| `minItems`, `maxItems` | tuples: `[T] \| [T, T]` |
| `items: [A, B]` or `prefixItems: [A, B]` | tuples: `[] \| [A] \| [A, B, ...unknown[]]`. To allow no more items, add `additionalItems: false` (next to `prefixItems`: `items: false`) |
| `allOf` | `A & B` |
| `anyOf`, `oneOf` | `A \| B`. A property that a member can't have is `never` in it: `{path: string; git?: never} \| {git: string; path?: never}` |
| `$ref` | the referenced type, from the same file, another file or a URL |
| [`extends`](https://github.com/json-schema/json-schema/wiki/Extends/014e3cd8692250baad70c361dd81f6119ad0f696) (draft 3) | `interface B extends A`, or `type B = A & {…}` where they disagree on the values of a property |
| `description`, `deprecated` | JSDoc comment, `@deprecated` |
| `default` | `@default 18` in the comment of the property, unless it is longer than 100 characters |

## Type names

A type is named after its schema's `title`, else its `$id`, else its key in `definitions` or `$defs`, else its file. To choose names yourself, use [`customName`](options.md).

- **An `$id` that is a URL:** the type for a whole file is named after the file, or after the name you pass to `compile()`. Any other is named after the last part of the URL: `https://example.com/order.json` gives `Order`, or `HttpsExampleComOrderJson` if another type wants that name.
- **Same title, same type:** schemas that are identical share one type.
- **Same title, different types:** each is named after the place it is in, so that adding one doesn't rename the others. A definition keeps its name if anything uses it as it is.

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

- **Items without a name** get one if an array with `maxItems` or `minItems` would repeat them so often that it makes the output shorter: `PersonFriendsItem` for the property `friends` of `Person`. To choose the name, give the items a `title`.
- **A title on a plain type** such as `string`, `string | null` or `number[]` is a comment. To get a named type, put the schema in `definitions`.

## Choose the type yourself

Two extra keywords in your schema control the output.

**`tsType`** replaces the generated type with your own:

```json
{"type": "string", "tsType": "Date"}
```

With the options `validators` and `exportSchema`, it has to be [a simple type](validators.md#schemas-that-you-didnt-write).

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

Write such types to a `.ts` file (`-o level.ts`), not a `.d.ts` file. An enum is also a value, and a `.d.ts` file has none, so bundlers such as esbuild can't build code that uses `Level.High`.

Give one distinct name per value. A name that looks like a number gets a leading underscore (`_1`). If the `enum` holds anything besides strings and numbers, it becomes a union and the names are not used.

## Newer drafts

Versions of JSON Schema are called drafts. The table above covers draft 4 and the simpler keywords of later ones. These need more explanation. All of them work whatever your `$schema` says.

| Keyword | Since | What it does |
|-|-|-|
| `true` or `false` as a schema | draft 6 | `unknown` or `never` |
| `propertyNames` | draft 6 | The names in an `enum` or `const` become optional properties, and no others are allowed. Other rules for names are [ignored](https://github.com/bcherny/json-schema-to-typescript/issues/337) |
| `$id`, `$anchor` | draft 6, 2019-09 | `$ref`s can lead to them. A relative `$ref` that no `$id` matches leads to a file next to the one it is in. If there is none, and the `$id` around it is an HTTP URL, it is downloaded from there |
| `readOnly` | draft 7 | A `readonly` property, with the [`readonlyKeyword` option](options.md) |
| `$defs` | 2019-09 | Same as `definitions` |
| `$ref` next to other keywords | 2019-09 | Keywords that add to the target, such as `properties` or `required`, give `Foo & {…}`. Keywords that adjust it, such as `type`, `enum` or `additionalProperties`, give a changed copy, which may get a name of its own |
| `unevaluatedProperties`, `unevaluatedItems` | 2019-09 | Like `additionalProperties` and `additionalItems`, but the type stays open where another keyword may allow more |
| `dependentRequired` | 2019-09 | A union: `{card?: never} \| {address: string}` if a `card` needs an `address`. With more than five in a schema, they are ignored. Lists in draft 4's `dependencies` work the same way |
| `if`, `then`, `else` | draft 7 | A union with a member for each value of the property that the `if` tests: `{by: 'email'; to: string} \| {by: 'post'}`. The schema has to list the values, as in an `enum`; otherwise, only whether the property is there counts. A member says which properties are required or not allowed, is a closed object if its `then` or `else` has `additionalProperties: false` (not with the option `unknownAny: false`), and gives a type to those that have none outside the `then` or `else`. The rest is ignored |
| `$dynamicRef`, `$recursiveRef` | 2020-12, 2019-09 | The matching anchor in the schema you compile, or else the only one there is. `unknown` if several match |

## Not supported

Ignored for now: `dependentSchemas`, [`examples`](https://github.com/bcherny/json-schema-to-typescript/issues/237) and `$vocabulary`.

Ignored because a TypeScript type can't check them:

- **Numbers:** `minimum`, `maximum`, `exclusiveMinimum`, `exclusiveMaximum`, `multipleOf`, `divisibleBy`
- **Strings:** `pattern`, `minLength`, `maxLength`, `contentMediaType`, `contentEncoding`, `contentSchema`, and `format` (unless you use the [`formatTypes` option](options.md))
- **Arrays:** `uniqueItems`, `contains`, `minContains`, `maxContains`
- **Objects:** `maxProperties`, `writeOnly`, `dependencies` that are schemas, and `minProperties` (unless it makes every property required)
- **Combinations:** `disallow`, most uses of `not`, and the "exactly one" part of `oneOf` where it isn't about which properties there are
