# json-schema-to-typescript [![Build Status][build]](https://github.com/bcherny/json-schema-to-typescript/actions?query=branch%3Amaster+workflow%3ACI) [![npm]](https://www.npmjs.com/package/json-schema-to-typescript) [![mit]](https://opensource.org/licenses/MIT) ![node]

[build]: https://img.shields.io/github/actions/workflow/status/bcherny/json-schema-to-typescript/ci.yml?style=flat-square
[npm]: https://img.shields.io/npm/v/json-schema-to-typescript.svg?style=flat-square
[mit]: https://img.shields.io/npm/l/json-schema-to-typescript.svg?style=flat-square
[node]: https://img.shields.io/badge/Node.js-22.19+-417e37?style=flat-square

> Turn [JSON Schema](https://json-schema.org) and [OpenAPI](https://www.openapis.org) into TypeScript types, from the command line or from code.

Upgrading from version 17 or earlier? Your types will change: see [the upgrade guide](docs/upgrading.md).

## Example

A JSON Schema:

```json
{
  "title": "Person",
  "type": "object",
  "properties": {
    "name": {"type": "string"},
    "age": {"type": "integer", "description": "Age in years"},
    "hairColor": {"enum": ["black", "brown", "blue"]}
  },
  "required": ["name"],
  "additionalProperties": false
}
```

The TypeScript it turns into:

```ts
export interface Person {
  name: string;
  /**
   * Age in years
   */
  age?: number;
  hairColor?: "black" | "brown" | "blue";
}
```

Edit this example and others [on the website](https://bcherny.github.io/json-schema-to-typescript/), or try your own schema in the [playground](https://bcherny.github.io/json-schema-to-typescript/playground/).

## Installation

Try it on a schema of yours, without installing anything:

```sh
npx json-schema-to-typescript person.json
```

To keep it in your project:

```sh
npm install --save-dev json-schema-to-typescript
```

Requires Node.js 22.19 or later. On Node.js 16–20, install `json-schema-to-typescript@16`.

## Usage

From the [command line](docs/cli.md), with JSON or YAML files. `json2ts` is the installed package's command (without it, `npx json2ts` downloads an unrelated package):

```sh
npx json2ts -i person.json -o person.d.ts   # one file
npx json2ts -i schemas/ -o types/           # a directory
npx json2ts -i schemas/ -o types.d.ts       # a directory, into one file
npx json2ts -i openapi.yaml -o api.ts       # an OpenAPI document, with its paths
```

To compile more than one thing, or to set options in code, run `npx json2ts init`. It writes a [config file](docs/cli.md#config-file) for you to edit:

```js
// json2ts.config.ts
import {defineConfig} from 'json-schema-to-typescript'

export default defineConfig({input: 'schemas', output: 'types'})
```

Then `npx json2ts` generates the types, `npx json2ts --watch` keeps them up to date, and `npx json2ts --check` checks them in CI. There is also a [Vite plugin](docs/cli.md#with-vite).

From [code](docs/api.md):

```js
import {compile, compileFromFile} from 'json-schema-to-typescript'

const fromFile = await compileFromFile('person.json')
const fromObject = await compile({type: 'string'}, 'Name')
```

## Options

By default, objects allow extra properties unless the schema says otherwise. To change that, pass `--no-additionalProperties`, or `{additionalProperties: false}` in code. See [all options](docs/options.md).

## Documentation

Also [on the website](https://bcherny.github.io/json-schema-to-typescript/docs/), where you can edit the examples.

- [Command line](docs/cli.md): config file, directories, shared types, regenerating types when schemas change, checking data with Ajv
- [API](docs/api.md): the functions, and running in a browser
- [Options](docs/options.md): every option, and `$ref`s to other files
- [Validators](docs/validators.md): code that checks data against your types while your program runs
- [OpenAPI](docs/openapi.md): types for a whole API, and how to switch from openapi-typescript
- [JSON Schema support](docs/json-schema.md): what each keyword becomes, how types are named, and what isn't supported
- [Upgrading](docs/upgrading.md) from an older version
- [Changelog](CHANGELOG.md)

## Alternatives

Pick by what you start from:

- **JSON Schema files, or an [OpenAPI](docs/openapi.md) document:** this library.
- **A JSON Schema written in your TypeScript code:** [json-schema-to-ts](https://github.com/ThomasAribart/json-schema-to-ts). It has no files to generate.
- **Sample JSON, or types for several languages:** [quicktype](https://github.com/glideapps/quicktype). It can also write code that checks JSON at runtime.

See [how they compare](docs/alternatives.md).

## Who uses it

[Amazon](https://github.com/aws/aws-toolkit-vscode/blob/HEAD/packages/toolkit/scripts/build/generateConfigurationAttributes.ts) ·
[Apache Airflow](https://github.com/apache/airflow/blob/HEAD/ts-sdk/scripts/generate-supervisor.mjs) ·
[Expo](https://github.com/expo/expo/blob/HEAD/packages/@expo/config-types/scripts/generate.js) ·
[Grafana](https://github.com/grafana/grafana/blob/HEAD/package.json) ·
[JupyterLab](https://github.com/jupyterlab/jupyterlab/blob/HEAD/packages/lsp/schema.js) ·
[Microsoft](https://github.com/microsoft/vscode/blob/HEAD/build/agentHost/generateCopilotMetadata.ts) ·
[Mozilla](https://github.com/mdn/browser-compat-data/blob/HEAD/scripts/generate-types.js) ·
[NASA](https://github.com/nasa/cumulus/blob/HEAD/packages/schemas/src/generate-types.ts) ·
[Oxc](https://github.com/oxc-project/oxc/blob/HEAD/apps/oxlint/scripts/generate-config-types.ts) ·
[Posit](https://github.com/rstudio/rstudio/blob/HEAD/src/node/desktop/scripts/generate.ts) ·
[Shopify](https://github.com/Shopify/cli/blob/HEAD/packages/app/src/cli/models/extensions/specifications/type-generation.ts) ·
[Sourcegraph](https://github.com/sourcegraph/create/blob/HEAD/package.json) ·
[Stryker](https://github.com/stryker-mutator/stryker-js/blob/HEAD/tasks/generate-json-schema-to-ts.js) ·
[See more](https://github.com/bcherny/json-schema-to-typescript/network/dependents?package_id=UGFja2FnZS0xNjUxOTM5Mg%3D%3D)

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) to set up the repo and run the tests, and [ARCHITECTURE.md](ARCHITECTURE.md) for how the compiler works.
