# Real APIs

Makes types for the [OpenAPI](https://www.openapis.org) documents of real APIs, such as GitHub's, Stripe's and Amazon's. The documents come from the npm package [openapi-directory](https://github.com/httptoolkit/openapi-directory-js) ([MIT](https://github.com/httptoolkit/openapi-directory-js/blob/main/LICENSE)). [CI](../../.github/workflows/ci.yml) runs this on every pull request.

```sh
bun run build:server                     # it runs the build in dist/
bun run apis                             # up to 3 documents of each provider, 822 in all; about 40 s
bun run apis --all                       # all 2,637; under 2 minutes
bun run apis --filter stripe --out /tmp/apis     # some documents, and keep their types
```

The first run downloads 44 MB into `node_modules/.cache`. A new release of the package can't break this check, because [run.js](run.js) pins the version.

For each document, the script checks that:

- we make types without a crash, within a minute;
- TypeScript finds no error in them;
- each request and each schema in the document has a type.

It doesn't check that a type is right. [test/openapi.test.ts](../openapi.test.ts) does that, on small documents.

It leaves out the two documents of Microsoft Graph, which are 20 and 47 MB.

Every day, [another workflow](../../.github/workflows/daily.yml) runs all the documents. For the same check of openapi-typescript, see [bench/compare](../../bench/compare/README.md#real-apis).

## When it fails

The log names each document, with its first errors. Fix the bug, and add a small test for it to [test/openapi.test.ts](../openapi.test.ts).
