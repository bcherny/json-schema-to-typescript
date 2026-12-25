# Real-world schemas

Compiles large, widely used schemas (GitHub's API, Kubernetes, GitLab CI and more) and type-checks the output. It catches invalid TypeScript that only shows up in big schemas, such as a type declared twice.

[CI](../../.github/workflows/ci.yml) runs it on every pull request.

```sh
bun run build:server                       # it runs the build in dist/
bun run corpus                             # everything; about 30 s
node test/corpus/run.js                    # without the realWorld.* schemas from test/e2e; about 10 s
node test/corpus/run.js --only gitlab-ci --variant style --out /tmp/corpus    # one case, and save its output
```

Each schema is compiled three times, with different options (`VARIANTS` in [run.js](run.js)):

| variant | what it covers |
|---|---|
| `default` | what users get without options, Prettier included |
| `strict` | the options that add `\| undefined`, plus `unreachableDefinitions` |
| `style` | `type` instead of `interface`, `readonly`, closed objects, enums named after their values, `any` instead of `unknown` |

If a schema fails because of a bug in the generator, fix the bug. If you can't yet, open an issue and leave the schema out. Don't remove options from a variant to make it pass.

## Add or update a schema

[sources.json](sources.json) lists each schema's source, licence and compile options. The files are in [schemas/](schemas), except for three that come from [bench/fixtures](../../bench/fixtures/README.md).

1. Add an entry to sources.json, or change the `url` of an existing one. Pin the URL to a commit or tag. [update.js](update.js) explains `prep`.
2. Fetch the schema: `node test/corpus/update.js <name>`
3. Check it: `node test/corpus/run.js --only <name>`

A schema can't have a `$ref` to another file or a URL, because the check never uses the network.
