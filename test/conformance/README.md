# Spec conformance

Measures how closely generated types follow the JSON Schema spec, using the official [JSON-Schema-Test-Suite](https://github.com/json-schema-org/JSON-Schema-Test-Suite). [CI](../../.github/workflows/ci.yml) runs it on every pull request and fails if any result differs from [baseline.json](baseline.json).

```sh
bun run build:server            # it runs the build in dist/
bun run conformance             # compare with the baseline; about 10 s
bun run conformance --update    # record a new baseline
node test/conformance/run.js --filter draft7/ref.json --report rows.json    # a few groups, in full detail
```

The first run downloads the test suite. To use your own copy, pass `--suite <dir>`.

## When it fails

The log shows each group of tests that changed:

```
draft7/properties.json#0 (object properties validation)
    was: rejects 2/4 valid, accepts 0/2 invalid
    now: rejects 3/4 valid, accepts 0/2 invalid
    rejects {"foo":1,"bar":"baz"}: TS2322: Type 'number' is not assignable to type 'string'.
```

- **It got worse:** your change broke something. To debug it, pass the group's id to `--filter`, with `--report`.
- **It got better:** run `bun run conformance --update` and commit baseline.json, so that reviewers can see what improved.
- **Both:** fix what got worse. If it's the price of the improvement, say so in the pull request and update the baseline.
- **"recorded for another suite commit or mutation seed":** `SUITE_COMMIT`, `MUTATION_SEED` or `MUTATION_COUNT` changed in [run.js](run.js). Update the baseline.

The result is the same on every run, so a difference is never noise.

## How it works

A test group is one schema, with example values marked valid or invalid. For each group, the script compiles the schema, then asks TypeScript whether each value fits the generated type. Every schema is compiled with the `$schema` of the draft it tests, which the suite leaves out for drafts 4, 6 and 7.

Each group has one line in the baseline:

- `[valid values rejected, valid values, invalid values accepted, invalid values]`. The first and third should be low.
- `"crash"` if the schema didn't compile, `"invalid-output"` if the result isn't valid TypeScript, or `"timeout"`.

Neither score can reach zero. TypeScript can't express rules like "a number below 5", so some invalid values always pass. And we read `properties` without a `type` as "this is an object", which the spec doesn't.

These are counts, so fixing one value and breaking another in the same group shows no change. Use `--report` to see each value.

Groups that rely on `$id`-relative, `$anchor`, URN or metaschema references show as `"crash"`, because the resolver doesn't support them.

The suite tests one keyword at a time, at the top of a schema. To cover nesting, [mutate.js](mutate.js) adds 1,000 combinations, such as a suite schema inside `properties` or `anyOf`. They are the same on every run.
