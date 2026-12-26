# Comparison with other libraries

Measures the types that this library and [its alternatives](../../README.md#alternatives) make from the same JSON Schemas: how correct they are, and how long they take.

```sh
bun run build:server                               # it runs the build in dist/
node bench/compare/compare.mjs                     # everything; about 2 minutes
node bench/compare/compare.mjs --report results    # also save every result, value by value
```

The first run installs the other libraries in `node_modules/.cache/compare`, so they don't become dependencies. Their versions are at the top of [compare.mjs](compare.mjs), and how each is called is in [libraries.cjs](libraries.cjs).

If a number looks unfair to a library, please [open an issue](https://github.com/bcherny/json-schema-to-typescript/issues).

## What is compared

Maintained, widely used libraries that make TypeScript types from JSON Schema, each with its default options.

- **[quicktype](https://github.com/glideapps/quicktype)** turns `date-time` strings into `Date`s when it parses JSON. We count its `Date` as a string, since the test values are JSON.
- **[json-schema-to-ts](https://github.com/ThomasAribart/json-schema-to-ts)** is typed for draft 7, so we only show it there. It reads `not` and `if` when you turn that on, which has its own row.
- **[openapi-typescript](https://github.com/openapi-ts/openapi-typescript)** only takes OpenAPI. We put each schema in the `components` of an OpenAPI 3.1 document, whose schemas are JSON Schema 2020-12, so we only show it there. By default its objects have no index signature, so an object literal with an extra property is an error. Its `additionalProperties` option adds one, and has its own row.

Left out:

- [json-schema-to-zod](https://github.com/StefanTerdell/json-schema-to-zod): no longer maintained since March 2026, and it makes Zod validators.
- [@hey-api/openapi-ts](https://github.com/hey-api/hey-api): makes API clients from OpenAPI. openapi-typescript is the closer match.
- [json-schema-to-typescript-lite](https://www.npmjs.com/package/json-schema-to-typescript-lite): a smaller fork of this library.

## Correctness

The official [JSON-Schema-Test-Suite](https://github.com/json-schema-org/JSON-Schema-Test-Suite) has small schemas, each with values marked valid or invalid. For each schema we make the type, then ask TypeScript whether it accepts each value, with the same [script](../../test/conformance/README.md) that tests this library.

- **Higher is better** in every column but the first. Read the last two together: `unknown` accepts every valid value and rejects no invalid one.
- **No library can reject every invalid value**, because TypeScript can't express rules such as `minimum` or `pattern`.
- **A schema without a type** is one where the library fails or its output isn't valid TypeScript. None of its values count as accepted or rejected.
- **With implied types** also counts values that a type rejects because it reads `properties` without a `type` as "this is an object", or `items` as "this is an array". The spec allows any other value there, but few people who write such a schema mean that. This library does it on purpose.
- **Schemas that refer to another file** are left out, since not every library can load one.

The results below are from 2026-12-26, with quicktype 27.0.0, json-schema-to-ts 3.1.1 and openapi-typescript 7.13.0, on Node.js 22.24 and TypeScript 6.0.3.

### Draft 4: 150 schemas, 346 valid values, 251 invalid values

| | schemas without a type | valid values accepted | …and with implied types | invalid values rejected |
|-|-|-|-|-|
| json-schema-to-typescript | TBD | TBD | TBD | TBD |
| quicktype | 12 | 317 (92%) | 317 (92%) | 128 (51%) |

### Draft 6: 219 schemas, 463 valid values, 349 invalid values

| | schemas without a type | valid values accepted | …and with implied types | invalid values rejected |
|-|-|-|-|-|
| json-schema-to-typescript | TBD | TBD | TBD | TBD |
| quicktype | 17 | 427 (92%) | 427 (92%) | 153 (44%) |

### Draft 7: 244 schemas, 536 valid values, 364 invalid values

| | schemas without a type | valid values accepted | …and with implied types | invalid values rejected |
|-|-|-|-|-|
| json-schema-to-typescript | TBD | TBD | TBD | TBD |
| quicktype | 17 | 500 (93%) | 500 (93%) | 157 (43%) |
| json-schema-to-ts | 1 | 523 (98%) | 523 (98%) | 104 (29%) |
| json-schema-to-ts, `parseNotKeyword` and `parseIfThenElseKeywords` | 1 | 523 (98%) | 523 (98%) | 107 (29%) |

### 2019-09: 353 schemas, 718 valid values, 501 invalid values

| | schemas without a type | valid values accepted | …and with implied types | invalid values rejected |
|-|-|-|-|-|
| json-schema-to-typescript | TBD | TBD | TBD | TBD |
| quicktype | 25 | 663 (92%) | 663 (92%) | 190 (38%) |

### 2020-12: 359 schemas, 739 valid values, 507 invalid values

| | schemas without a type | valid values accepted | …and with implied types | invalid values rejected |
|-|-|-|-|-|
| json-schema-to-typescript | TBD | TBD | TBD | TBD |
| quicktype | 24 | 685 (93%) | 685 (93%) | 188 (37%) |
| openapi-typescript | 40 | 660 (89%) | 675 (91%) | 216 (43%) |
| openapi-typescript, `additionalProperties` | 40 | 673 (91%) | 688 (93%) | 184 (36%) |

## Recursive schemas

A definition can contain itself: through an object's property, or as an array of itself, such as the usual definition of "any JSON value":

```json
{"anyOf": [{"type": "string"}, {"type": "array", "items": {"$ref": "#/definitions/json"}}]}
```

| | through a property | through an array | through `additionalProperties` |
|-|-|-|-|
| json-schema-to-typescript | yes | yes | yes |
| quicktype | yes | fails: "Maximum call stack size exceeded" | fails, the same way |
| json-schema-to-ts | no | no | no |
| openapi-typescript | yes | the type has an error (`TS2502`) | yes |

## Real schemas and speed

The 14 published schemas that this repo tests with, such as Docker Compose, GitLab CI, tsconfig.json and a Kubernetes Deployment: [test/corpus](../../test/corpus/README.md) and [bench/fixtures](../fixtures/README.md). We chose them and fix what they break here, so expect this library to do well on them.

- **Schemas typed** have a type without TypeScript errors that isn't just `any` or `unknown`. For json-schema-to-ts, only the 9 draft 7 schemas count.
- **Generate** is the time to make the types, including loading the library. **Type-check** is how long TypeScript then takes to read them. For json-schema-to-ts that is all the work, and it happens every time you compile or open the file.
- **Times** are the median of 3 runs, for the 8 schemas that every library can type.

| | schemas typed | generate 8 | type-check 8 |
|-|-|-|-|
| json-schema-to-typescript | TBD | TBD | TBD |
| json-schema-to-typescript, `format: false` | TBD | TBD | TBD |
| quicktype | 14 of 14 | 0.6 s | 0.1 s |
| json-schema-to-ts | 6 of 9 | 0.0 s | 2.1 s |
| openapi-typescript | 12 of 14 | 0.7 s | 0.1 s |

The schemas that a library can't type:

- **json-schema-to-ts:** Dependabot and GitHub workflows are recursive, which it doesn't support (`TS2589`). GitLab CI doesn't fit the library's own type for a JSON Schema (`TS2344`).
- **openapi-typescript:** Dependabot and GitHub workflows give types that refer to a property that isn't there, or to themselves (`TS2339`, `TS2502`).
