# Contributing

json-schema-to-typescript turns JSON Schemas into TypeScript types. [ARCHITECTURE.md](ARCHITECTURE.md) explains how the code is laid out.

## Setup

Install [Node.js](https://nodejs.org) 22.19 or later and [bun](https://bun.sh), which installs dependencies and runs the scripts and tests. CI uses the bun version in [.bun-version](.bun-version).

```sh
git clone https://github.com/bcherny/json-schema-to-typescript.git
cd json-schema-to-typescript
bun install
bun run test
```

`bun run test` is what CI runs: formatting, lint, types and a build, then the tests.

## Add a test

Every change needs a test. Most are a file in [test/e2e](test/e2e) that exports a schema, and options if it needs them:

```ts
// test/e2e/myFeature.ts
export const input = {
  title: 'MyFeature',
  type: 'object',
  properties: {name: {type: 'string'}},
}

export const options = {
  additionalProperties: false,
}
```

The first run records the generated TypeScript in [a snapshot](test/__snapshots__/e2e.test.ts.snap). Check that it is what you expect, and commit it.

```sh
bun run build:server           # the CLI tests run the build in dist/, so rebuild after changing src/
bun test -t myFeature          # only tests whose name matches, such as your e2e file
bun test cli                   # only test files whose name matches, such as test/cli.test.ts
bun run tdd                    # rerun on every change
VERBOSE=true bun run tdd       # and log what each compiler phase does
bun test --update-snapshots    # accept changed output
```

To run a single e2e test, export `const only = true` from its file. To skip one, export `const exclude = true`. To set breakpoints, use [bun's debugger](https://bun.sh/docs/runtime/debugger).

## Other checks

CI also runs these. Run `bun run build:server` first.

| Command | What it checks |
|-|-|
| `bun run corpus` | Large real-world schemas compile to valid TypeScript ([more](test/corpus/README.md)) |
| `bun run conformance` | Generated types match the JSON Schema spec as well as before, and accept real files ([more](test/conformance/README.md)). If your change improves the score, run `bun run conformance --update` and commit the new baseline |
| `bun run schemastore` | Over 1,000 public schemas compile, and real files fit their types ([more](test/schemastore/README.md)). Record improvements with `bun run schemastore --update` |
| `bun run apis` | The types for 800 real OpenAPI files compile, cover every request, and fit the examples in the files ([more](test/apis/README.md)) |
| `bun run browser` | The package runs in Chrome, bundled without any setup. Set `CHROME` to its path if it isn't found |
| `bun run conformance:validators` | [Validators](docs/validators.md) give the right answers in the official JSON Schema tests |
| `bun run schemastore:validators` | Validators give the right answers for the example files of public schemas ([more](test/schemastore/README.md#validators)) |
| `bun run fuzz:ci` | 500 random schemas compile without crashing or hanging ([more](test/fuzz/README.md)) |
| `bun run fuzz:cli` | 2,000 random commands do what they should ([more](test/fuzz/README.md#the-command-line)) |
| `bun run fuzz:values` | The types of 1,000 random schemas accept valid values ([more](test/fuzz/README.md#values)) |
| `bun run fuzz:validators` | Validators agree with Ajv on random schemas and values ([more](test/fuzz/README.md#validators)) |

If your change affects speed, compare `node bench/bench.mjs` before and after it ([more](bench/README.md)). CI doesn't run this one.

## Releasing

To release, merge a pull request that:

1. Bumps `version` in [package.json](package.json), following [semver](https://semver.org).
2. Adds a `## <version>` section to [CHANGELOG.md](CHANGELOG.md), which becomes the GitHub release notes. Write it for someone who has never seen the code: say what changes for them and what to do about it. Dependabot and Renovate copy these notes into their pull requests, and Dependabot cuts them short. So start each section of version 18 with the line "Coming from version 17 or older?" from [18.4.0](CHANGELOG.md#1840), and add this to it: "Does this pull request fail because generated files changed? [Generate them again](https://github.com/bcherny/json-schema-to-typescript/blob/master/docs/upgrading.md#if-a-bots-pull-request-fails) on its branch."

[publish.yml](.github/workflows/publish.yml) then tests the package, publishes it to npm, tags it and creates the GitHub release. Don't run `npm publish` yourself. Merges that don't change `version` publish nothing. A version lower than the latest can't be published this way.

To let people try a risky release first, give it a prerelease version, such as `18.0.0-rc.1`. It goes to npm's `next` tag, so only people who ask for it get it. Point them to the exact version, because `next` stays on the last prerelease after the final release:

```sh
npm install json-schema-to-typescript@18.0.0-rc.1
```

If `npm publish` fails with `E404`, npm no longer trusts the workflow. On npmjs.com, open the package's *Settings* → *Trusted publishing* and add a GitHub Actions publisher: user `bcherny`, repository `json-schema-to-typescript`, workflow `publish.yml`, environment `npm-publish`, with `npm publish` allowed. If that GitHub environment is gone, create it again under the repository's *Settings* → *Environments*, and allow deployments only from `master`: otherwise any branch could publish. Then rerun the failed job within 2 days, or npm drops the new publisher. There is no npm token to set up: see [trusted publishing](https://docs.npmjs.com/trusted-publishers).
