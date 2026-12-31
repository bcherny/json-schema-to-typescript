# Alternatives

The [README](../README.md#alternatives) says when to use which.

| | json-schema-to-typescript | quicktype | json-schema-to-ts | openapi-typescript |
|-|-|-|-|-|
| Output | TypeScript types | types and parsing code, in 30+ languages | no files: TypeScript works out the type | TypeScript types |
| Types for the requests in an [OpenAPI](openapi.md) file | 3.0 to 3.2 | no | no | 3.0 and 3.1 |
| Works with TypeScript 7 | yes | yes | yes | no |
| `$ref` to other files and URLs | yes | yes | you pass in each schema | yes |
| Schemas that refer to themselves | yes | [some](https://github.com/bcherny/json-schema-to-typescript/blob/master/bench/compare/results.md#recursive-schemas) | no | [some](https://github.com/bcherny/json-schema-to-typescript/blob/master/bench/compare/results.md#recursive-schemas) |
| Comments from `description` | yes | yes | no | yes |
| Runs in the browser | [yes](api.md#in-a-browser) | yes | nothing to run | yes, with some setup |
| Install size | 3.1 MB | 12.8 MB | 0.5 MB | 15.7 MB |

The authors of openapi-typescript [stopped developing it](https://github.com/openapi-ts/openapi-typescript/issues/2874) in September 2026. There are two ways to replace it:

- [openapi-typesafe](https://github.com/openapi-typesafe/openapi-typesafe) is a fork of it. Use it if you want the same output: its [test on 1,820 API files](https://github.com/openapi-typesafe/openapi-typesafe/blob/main/docs/compatibility.md) found no different types. In December 2026, version 1.0 was still a release candidate.
- json-schema-to-typescript also gives you functions that check data, and types for your other JSON Schema files. Some of its types differ. Here is [how to switch](openapi.md#switch-from-openapi-typescript).

We [tested](https://github.com/bcherny/json-schema-to-typescript/blob/master/bench/compare/README.md) how well the types match the schemas:

- The types from json-schema-to-typescript caught the most invalid data.
- json-schema-to-ts accepted slightly more of the valid data. But TypeScript can't work out its types for some large schemas, such as the one for GitHub workflows.
- json-schema-to-typescript was the fastest on the eight published schemas that all four could handle. We picked those schemas, so [your results](https://github.com/bcherny/json-schema-to-typescript/blob/master/bench/compare/results.md) may differ.
