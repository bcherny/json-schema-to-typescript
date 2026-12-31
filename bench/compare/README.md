# Comparison with other libraries

Measures the types that this library and others make from the same JSON Schemas: how correct they are, how long they take, and how much memory and disk space the library needs.

```sh
bun run build:server                               # it runs the build in dist/
node bench/compare/compare.mjs                     # everything; about 6 minutes
node bench/compare/compare.mjs --report results    # also save every result, value by value
```

The first run installs the other libraries in `node_modules/.cache/compare`, so they don't become dependencies. Their versions are at the top of [compare.mjs](compare.mjs), and how each is called is in [libraries.cjs](libraries.cjs).

The latest numbers are in [results.md](results.md). If a number looks unfair to a library, please [open an issue](https://github.com/bcherny/json-schema-to-typescript/issues).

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

## SchemaStore

The public schemas on [SchemaStore](https://www.schemastore.org), each with the example files that it keeps for it. TypeScript checks every file against the type, with the same [script](../../test/schemastore/README.md) that tests this library. Only schemas whose `$ref`s all start with `#` count.

- Files of a **schema without a type** count as neither accepted nor rejected.
- **openapi-typescript** makes a property with a `default` required, because a server fills it in. These are files that people write, so one row turns that off (`defaultNonNullable`). It isn't made for these drafts of JSON Schema either.
- **json-schema-to-ts** is left out: TypeScript takes too long to work out its types for the larger schemas.

## Real APIs

The OpenAPI 3 documents in [openapi-directory](https://github.com/APIs-guru/openapi-directory), from GitHub, Stripe, Amazon and many others, with the same [script](../../test/apis/README.md) that tests this library. We fix what they break here, so expect this library to do well on them.

- **A library fails** on a document if it stops with an error and writes no types.
- **Types with errors** don't compile, or leave out a request or a schema of the document.
- **Three documents** don't count. Two are very large (Microsoft Graph). In the third (PeerTube), openapi-typescript downloads the examples, so its result depends on that server.

## Real schemas and speed

The 14 published schemas that this repo tests with, such as Docker Compose, GitLab CI, tsconfig.json and a Kubernetes Deployment: [test/corpus](../../test/corpus/README.md) and [bench/fixtures](../fixtures/README.md). We chose them and fix what they break here, so expect this library to do well on them.

- **Schemas typed** have a type without TypeScript errors that isn't just `any` or `unknown`. Parts of it can be. For json-schema-to-ts, only the 9 draft 7 schemas count.
- **Generate** is the time to make the types, including loading the library. **Type-check** is how long TypeScript then takes to read them. For json-schema-to-ts that is all the work, and it happens every time you compile or open the file.
- **Memory** is the most that one process used to do both, with Node.js and TypeScript included. openapi-typescript brings its own TypeScript 5.9, so its times and memory are with that one.
- **Times and memory** are the median of 3 runs, for the schemas that every library can type.

## Install size

What installing each library alone adds to `node_modules`, without TypeScript, which its users have already. For quicktype that is `quicktype-core`, the library without the command line. For this library it is the package as it would be published from your checkout.
