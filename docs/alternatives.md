# Alternatives

These tools also turn JSON Schema into TypeScript types. For when to use which, see the [README](../README.md#alternatives).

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

The authors of openapi-typescript [stopped developing it](https://github.com/openapi-ts/openapi-typescript/issues/2874) in September 2026. Here is [how to switch](openapi.md#switch-from-openapi-typescript).

We [tested](https://github.com/bcherny/json-schema-to-typescript/blob/master/bench/compare/README.md) how well the types match the schemas:

- The types from json-schema-to-typescript caught the most invalid data.
- json-schema-to-ts accepted slightly more of the valid data. But TypeScript can't work out its types for some large schemas, such as the one for GitHub workflows.
- json-schema-to-typescript was the fastest on the eight published schemas that all four could handle. We picked those schemas, so your results may differ.

See the [numbers](https://github.com/bcherny/json-schema-to-typescript/blob/master/bench/compare/results.md).
