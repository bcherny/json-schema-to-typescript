# Results of the comparison

From 2026-12-30: json-schema-to-typescript 18.0.0, quicktype 27.0.0, json-schema-to-ts 3.1.1 and openapi-typescript 7.13.0, on Node.js 22.24 and TypeScript 6.0.3. See [README.md](README.md) for what the columns mean and how to run this yourself.

## Test suite

### Draft 4: 150 schemas, 346 valid values, 251 invalid values

| | schemas without a type | valid values accepted | …and with implied types | invalid values rejected |
|-|-|-|-|-|
| json-schema-to-typescript | 0 | 321 (93%) | 341 (99%) | 169 (67%) |
| quicktype | 12 | 317 (92%) | 317 (92%) | 128 (51%) |

### Draft 6: 219 schemas, 463 valid values, 349 invalid values

| | schemas without a type | valid values accepted | …and with implied types | invalid values rejected |
|-|-|-|-|-|
| json-schema-to-typescript | 0 | 437 (94%) | 457 (99%) | 243 (70%) |
| quicktype | 17 | 427 (92%) | 427 (92%) | 153 (44%) |

### Draft 7: 244 schemas, 536 valid values, 364 invalid values

| | schemas without a type | valid values accepted | …and with implied types | invalid values rejected |
|-|-|-|-|-|
| json-schema-to-typescript | 0 | 510 (95%) | 530 (99%) | 247 (68%) |
| quicktype | 17 | 500 (93%) | 500 (93%) | 157 (43%) |
| json-schema-to-ts | 1 | 523 (98%) | 523 (98%) | 159 (44%) |
| json-schema-to-ts, `parseNotKeyword` and `parseIfThenElseKeywords` | 1 | 522 (97%) | 522 (97%) | 167 (46%) |

### 2019-09: 353 schemas, 718 valid values, 501 invalid values

| | schemas without a type | valid values accepted | …and with implied types | invalid values rejected |
|-|-|-|-|-|
| json-schema-to-typescript | 0 | 685 (95%) | 711 (99%) | 302 (60%) |
| quicktype | 25 | 663 (92%) | 663 (92%) | 190 (38%) |

### 2020-12: 359 schemas, 739 valid values, 507 invalid values

| | schemas without a type | valid values accepted | …and with implied types | invalid values rejected |
|-|-|-|-|-|
| json-schema-to-typescript | 0 | 708 (96%) | 734 (99%) | 296 (58%) |
| quicktype | 24 | 685 (93%) | 685 (93%) | 188 (37%) |
| openapi-typescript | 40 | 660 (89%) | 675 (91%) | 216 (43%) |
| openapi-typescript, `additionalProperties` | 40 | 673 (91%) | 688 (93%) | 184 (36%) |

## SchemaStore: 950 schemas, 2,284 valid files, 1,716 invalid files

| | schemas without a type | valid files accepted | invalid files rejected |
|-|-|-|-|
| json-schema-to-typescript | 0 | 2279 (99.8%) | 1233 (71.9%) |
| quicktype | 28 | 2175 (95.2%) | 983 (57.3%) |
| openapi-typescript | 27 | 809 (35.4%) | 1111 (64.7%) |
| openapi-typescript, `additionalProperties` | 27 | 1053 (46.1%) | 951 (55.4%) |
| openapi-typescript, `additionalProperties`, no `defaultNonNullable` | 27 | 1779 (77.9%) | 735 (42.8%) |

json-schema-to-ts is left out, because TypeScript takes too long on the larger schemas. openapi-typescript isn't made for these drafts.

## Install size

| | packages | size |
|-|-|-|
| json-schema-to-typescript | 8 | 3.1 MB |
| quicktype | 28 | 12.8 MB |
| json-schema-to-ts | 3 | 0.5 MB |
| openapi-typescript | 32 | 15.7 MB |

## 2,636 real APIs

From 2026-12-31: json-schema-to-typescript 18.3.0, openapi-typescript 7.13.0 and openapi-directory 1.3.17, checked with TypeScript 7.0.2.

| | fails | types with errors | types without errors |
|-|-|-|-|
| json-schema-to-typescript | 0 | 0 | 2,636 |
| openapi-typescript | 2 | 27 | 2,607 |

## 14 real schemas

| | schemas typed | time to generate 8 | time to type-check 8 | memory for those 8 |
|-|-|-|-|-|
| json-schema-to-typescript | 14 of 14 | 0.4 s | 0.2 s | 160 MB |
| quicktype | 14 of 14 | 0.8 s | 0.2 s | 187 MB |
| json-schema-to-ts | 6 of 9 | 0.0 s | 2.6 s | 270 MB |
| openapi-typescript | 12 of 14 | 0.8 s | 0.2 s | 190 MB |

The schemas that a library can't type:

- **json-schema-to-ts:** TypeScript gives up on Dependabot and GitHub workflows as too deep (`TS2589`). GitLab CI doesn't fit the library's own type for a JSON Schema (`TS2344`).
- **openapi-typescript:** Dependabot and GitHub workflows give types that refer to a property that isn't there, or to themselves (`TS2339`, `TS2502`).

### Gaps

A type without errors can still leave out the main part of a schema. This shows whether each type rejects a number where the schema wants something else:

| | json-schema-to-typescript | quicktype | json-schema-to-ts | openapi-typescript |
|-|-|-|-|-|
| a service's `image` in Docker Compose | rejects | accepts | rejects | rejects |
| a job in GitHub workflows | rejects | accepts | no type | no type |
| a path in OpenAPI 3.0 | rejects | accepts | not draft 7 | accepts |
| a job in GitLab CI | accepts | rejects | no type | accepts |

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
