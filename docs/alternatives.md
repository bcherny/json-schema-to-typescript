# Alternatives

How this library compares with others that make TypeScript types from JSON Schema. To pick one by what you start from, see the [README](../README.md#alternatives).

| | json-schema-to-typescript | quicktype | json-schema-to-ts | openapi-typescript |
|-|-|-|-|-|
| Output | TypeScript types | types and parsing code, in 30+ languages | none: TypeScript computes the type | TypeScript types |
| Types for the paths of an [OpenAPI](openapi.md) document | 3.0 to 3.2 | no | no | 3.0 and 3.1 |
| Works with TypeScript 7 | yes | yes | yes | no |
| `$ref` to other files and URLs | yes | yes | you pass each schema in | yes |
| Schemas that refer to themselves | yes | [some](https://github.com/bcherny/json-schema-to-typescript/blob/master/bench/compare/results.md#recursive-schemas) | no | [some](https://github.com/bcherny/json-schema-to-typescript/blob/master/bench/compare/results.md#recursive-schemas) |
| Comments from `description` | yes | yes | no | yes |
| Runs in the browser | [yes](api.md#in-a-browser) | yes | nothing to run | yes, with some setup |
| Install size | 3.1 MB | 12.8 MB | 0.5 MB | 15.7 MB |

openapi-typescript is [no longer developed](https://github.com/openapi-ts/openapi-typescript/issues/2874), as of September 2026. Here is [how to switch](openapi.md#switch-from-openapi-typescript).

We also measured accuracy and speed:

- **Accuracy:** our types rejected the most invalid data. json-schema-to-ts accepted slightly more of the valid data, but TypeScript gives up on some large schemas with it, such as the one for GitHub workflows.
- **Speed:** ours was the fastest on the eight published schemas that all four could type. We picked those schemas, so your results may differ.

See [the numbers](https://github.com/bcherny/json-schema-to-typescript/blob/master/bench/compare/results.md) and [how we measured](https://github.com/bcherny/json-schema-to-typescript/blob/master/bench/compare/README.md).
