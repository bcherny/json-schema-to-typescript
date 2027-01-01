# Real APIs

Makes types for the [OpenAPI](https://www.openapis.org) documents of real APIs, such as GitHub's, Stripe's and Amazon's. The documents come from the npm package [openapi-directory](https://github.com/httptoolkit/openapi-directory-js) ([MIT](https://github.com/httptoolkit/openapi-directory-js/blob/main/LICENSE)). [CI](../../.github/workflows/ci.yml) runs this on every pull request.

```sh
bun run build:server                     # it runs the build in dist/
bun run apis                             # up to 3 documents of each provider, 822 in all; about 50 s
bun run apis --all                       # all 2,637; about 2 minutes
bun run apis --filter stripe --out /tmp/apis     # some documents, and keep their types
```

The first run downloads 44 MB into `node_modules/.cache`. A new release of the package can't break this check, because [run.js](run.js) pins the version.

For each document, the script checks that:

- we make types without a crash, within a minute;
- TypeScript finds no error in them;
- each request and each schema in the document has a type;
- the examples in the document fit their types.

[test/openapi.test.ts](../openapi.test.ts) checks more of each type, on small documents.

It leaves out the two documents of Microsoft Graph, which are 20 and 47 MB.

Every day, [another workflow](../../.github/workflows/daily.yml) runs all the documents. For the same check of openapi-typescript, see [bench/compare](../../bench/compare/README.md#real-apis).

## Examples

Many authors write an example next to a schema. All documents together have about 783,000. For each, [examples.js](examples.js) writes a line of code that only compiles if the example fits our type.

About 13,000 don't fit. Most are the author's mistake, such as text for a number. So the script asks [Ajv](https://ajv.js.org), another validator, whether the example fits its schema. If not, it doesn't count.

An example may also have properties that the schema doesn't list. [Our types for APIs leave them out](../../docs/openapi.md#good-to-know) on purpose. So the script removes these properties from the example, and checks it again.

That leaves the few in [known-rejections.json](known-rejections.json), each with the reason.

The script skips examples inside an `anyOf` or a `oneOf`, because our types have no name for one of its schemas.

## When it fails

The log names each document, with its first errors. Fix the bug, and add a small test for it to [test/openapi.test.ts](../openapi.test.ts).

If an example can't fit, add it to [known-rejections.json](known-rejections.json) with the reason. If one of those fits now, take it out.
