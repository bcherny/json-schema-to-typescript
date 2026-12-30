# Spec conformance

Measures how closely generated types follow the JSON Schema spec, using the official [JSON-Schema-Test-Suite](https://github.com/json-schema-org/JSON-Schema-Test-Suite). [CI](../../.github/workflows/ci.yml) runs it on every pull request, with the default options and then [with every other one](#options), and fails if any result differs from the baselines.

```sh
bun run build:server            # it runs the build in dist/
bun run conformance             # compare with the baselines; about 15 s
bun run conformance --update    # record new baselines
node test/conformance/run.js --filter draft7/ref.json --report rows.json    # a few groups, in full detail
```

The first run downloads the test suite. To use your own copy, pass `--suite <dir>`.

`bun run conformance:validators` runs the suite's 4,942 required tests with the code that the [`validators`](../../docs/validators.md) option generates. [validators.js](validators.js) lists the 5 that it gets wrong, and why.

## When it fails

The log shows each group of tests that changed:

```
draft7/properties.json#0 (object properties validation)
    was: rejects 2/4 valid, accepts 0/2 invalid
    now: rejects 3/4 valid, accepts 0/2 invalid
    rejects {"foo":1,"bar":"baz"}: TS2322: Type 'number' is not assignable to type 'string'.
```

- **It got worse:** your change broke something. To debug it, pass the group's id to `--filter`, with `--report`.
- **It got better:** run `bun run conformance --update` and commit the baselines, so that reviewers can see what improved.
- **Both:** fix what got worse. If it's the price of the improvement, say so in the pull request and update the baseline.
- **"recorded for another suite commit or mutation seed":** `SUITE_COMMIT`, `MUTATION_SEED` or `MUTATION_COUNT` changed in [run.js](run.js). Update the baseline.

A line that starts with `[readonly]` changed under that option set. If a group changed the same way with the default options, only that result is listed.

The result is the same on every run, so a difference is never noise.

## How it works

A test group is one schema, with example values marked valid or invalid. For each group, the script compiles the schema, then asks TypeScript whether each value fits the generated type. Each is compiled with the `$schema` of its draft, which the suite leaves out for drafts 4, 6 and 7. Schemas that are just `true` or `false` can't have one.

### Real files

The suite says little about how schemas are used. So [files/](files) has a few real GitHub workflows, Docker Compose files and GitLab CI files, and the run checks them against the types of the schemas in the [corpus](../corpus/README.md). [Ajv](https://ajv.js.org) confirms which ones are valid.

GitLab CI jobs can have any name, which our type can only describe as `unknown`. So the run also checks each job by itself, as `files/gitlab-ci/job`.

A valid file that our type rejects fails the run. That's a bug: fix it. If you can't yet, add the file to [known-rejections.json](known-rejections.json) with the reason, and record new baselines. Once it's fixed, the run fails until you take the file out again.

To add a file, pin its URL in [update-fixtures.js](update-fixtures.js), run that and record new baselines. Its licence has to let us copy it.

### Baselines

Each group has one line in [baseline.json](baseline.json):

- `[valid values rejected, valid values, invalid values accepted, invalid values]`. The first and third should be low.
- `"crash"` if the schema didn't compile, `"invalid-output"` if the result isn't valid TypeScript, or `"timeout"`.

Neither score can reach zero. TypeScript can't express rules like "a number below 5", so some invalid values always pass. And we read `properties` without a `type` as "this is an object", which the spec doesn't.

These are counts, so fixing one value and breaking another in the same group shows no change. Use `--report` to see each value.

Nothing is downloaded for a `$ref`. The suite's own remote schemas come with it, and the metaschemas are in [metaschemas/](metaschemas), copied from [json-schema-spec](https://github.com/json-schema-org/json-schema-spec).

The suite tests one keyword at a time, at the top of a schema. To cover nesting, [mutate.js](mutate.js) adds 1,000 combinations, such as a suite schema inside `properties` or `anyOf`. They are the same on every run.

## What it runs

| Id | Schemas | Values |
|---|---|---|
| `draft7/*.json` | the suite's required tests, drafts 4 to 2020-12 | the suite's |
| `draft7/optional/*.json` | the optional tests about references: `OPTIONAL` in [run.js](run.js) | the suite's |
| `draft7/mutation/*` | combinations of the required tests | the suite's |
| `metaschemas/*` | each draft's [metaschema](metaschemas), the schema for schemas | every schema in the suite. With the default options only, because checking them is slow |
| `documents/*` | the [Arazzo](https://github.com/OAI/Arazzo-Specification) and [AsyncAPI](https://github.com/asyncapi/spec) schemas | each project's [example documents](documents) |
| `files/*` | the [corpus](../corpus/README.md)'s GitHub workflow, Compose and GitLab CI schemas | [real files](#real-files). With the default options only, because some of the others reject valid files on purpose |
| `options/*` | [options.json](options.json) | our own |

To update `metaschemas/`, `documents/` and `files/`, change the commits in [update-fixtures.js](update-fixtures.js) and run it.

Left out:

- **Optional tests that types can't express:** `format`, regular expressions, `content`, `dependencies`, and numbers that JavaScript rounds.
- **The suite's `v1` folder:** the draft isn't final, and 364 of its 412 groups are copies of 2020-12's.
- **Draft 3:** it's from 2010, and we support draft 4 and later.
- **OpenAPI and Overlay documents:** their 3.0 to 3.2 and 1.0 to 1.1 schemas accept every valid example already. The [corpus](../corpus/README.md) compiles OpenAPI 3.0's.

## Options

An option can produce wrong types from a schema that is fine by default. So the run repeats under each option set in [variants.js](variants.js): every option that changes types, and a few combinations.

[baseline-options.json](baseline-options.json) lists, for each set, only the groups whose result differs from baseline.json:

```json
"ignoreMinAndMaxItems": {
  "options/array with maxItems": [0,2,1,1]
},
"readonly": {}
```

Some options reject valid values on purpose. For example, `removeOptionalIfDefaultExists` makes properties required. The comments in variants.js say which. `combined: harmless` turns on all the options that have no reason to, so it should never reject more than the defaults do.

The test suite has few titles, string enums and definitions, so [options.json](options.json) adds groups for them. Each one links to the part of the spec that it follows.

To debug one option set:

```sh
node test/conformance/run.js --variant ignoreMinAndMaxItems --report rows.json
```

If you add an option to the library, add it to variants.js too, or the run fails. After you change variants.js or options.json, record new baselines.
