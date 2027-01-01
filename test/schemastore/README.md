# Public schemas

Checks the types that we make for the schemas on [SchemaStore](https://www.schemastore.org), where editors get the schemas of `package.json`, GitHub workflows and about 1,000 other files. For most of them it also keeps example files, valid and invalid ones. [CI](../../.github/workflows/ci.yml) runs this on every pull request.

```sh
bun run build:server                     # it runs the build in dist/
bun run schemastore                      # compare with the baseline; about 40 s
bun run schemastore --update             # record a new baseline
bun run schemastore --filter eslintrc --report rows.json     # a few schemas, in full detail
```

For each schema, the script makes the type and has TypeScript check it. Then it checks each example file against the type, as if you had written `const file: Root = {…}`.

| 19.0.0, 1,045 schemas | |
|-|-|
| types that don't compile | 0 |
| valid files that the type accepts | 2,644 of 2,649 (99.8%) |
| invalid files that the type rejects | 1,361 of 1,890 (72%) |

No type can reject every invalid file: many are only wrong in ways that TypeScript can't express, such as a number that is too large or a string that doesn't match a `pattern`.

The script does the same with the option [`additionalProperties: false`](../../docs/options.md). It makes types reject properties that the schema doesn't list, though a valid file can have some. So here, a valid file may have such properties, and only has to fit apart from them. Of the 2,649 valid files, 52 more don't. For all but two, TypeScript says that a property isn't in the type.

35 more schemas are left out, because they refer to a file on another website. So are 8 example files that hold no value.

For the same numbers with other libraries, see [bench/compare](../../bench/compare/README.md).

## When it fails

The log lists every schema that got better or worse, as for the [conformance check](../conformance/README.md#when-it-fails).

- **It got worse:** fix it. If a valid file can't fit, add it to [known-rejections.json](known-rejections.json) with the reason, or to [known-rejections-closed.json](known-rejections-closed.json) if it's only with `additionalProperties: false`.
- **It got better:** run `bun run schemastore --update` and commit [baseline.json](baseline.json) and [baseline-closed.json](baseline-closed.json).

SchemaStore can't break this check, because baseline.json says which commit of it to use.

## Validators

```sh
bun run schemastore:validators                       # all schemas; 2 to 3 minutes
bun run schemastore:validators --filter eslintrc     # a few
```

[validators.js](validators.js) has our [validators](../../docs/validators.md) check the same example files, three times: with each schema alone, with 60 schemas in one output, and with 60 files that import each other. If an answer is wrong, the run fails. The few that we know of are in the script, each with the reason.

## Newer schemas

Every Monday, [another workflow](../../.github/workflows/daily.yml) runs `bun run schemastore --latest`, which uses SchemaStore as it is then. It only fails if a type doesn't compile, or rejects a valid file. Fix the bug or note the reason in known-rejections.json, then move to that commit:

```sh
bun run schemastore --latest --update
```

The schemas and files aren't in this repository. They are downloaded from [SchemaStore's](https://github.com/SchemaStore/schemastore) ([Apache 2.0](https://github.com/SchemaStore/schemastore/blob/master/LICENSE)).
