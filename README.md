# json-schema-to-typescript [![Build Status][build]](https://github.com/bcherny/json-schema-to-typescript/actions?query=branch%3Amaster+workflow%3ACI) [![npm]](https://www.npmjs.com/package/json-schema-to-typescript) [![mit]](https://opensource.org/licenses/MIT) ![node]

[build]: https://img.shields.io/github/actions/workflow/status/bcherny/json-schema-to-typescript/ci.yml?style=flat-square
[npm]: https://img.shields.io/npm/v/json-schema-to-typescript.svg?style=flat-square
[mit]: https://img.shields.io/npm/l/json-schema-to-typescript.svg?style=flat-square
[node]: https://img.shields.io/badge/Node.js-22.19+-417e37?style=flat-square

Generates TypeScript types from [JSON Schema](https://json-schema.org), a format that describes what JSON data looks like. It also reads [OpenAPI](https://www.openapis.org) files, which describe web APIs.

Version 18 generates different types than older versions. See [Upgrading](docs/upgrading.md).

## Example

This schema:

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

gives this type:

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

Try it with your own schema in the [playground](https://bcherny.github.io/json-schema-to-typescript/playground/).

## Installation

To try it without installing:

```sh
npx json-schema-to-typescript person.json
```

To install it:

```sh
npm install --save-dev json-schema-to-typescript
```

You need Node.js 22.19 or later. For Node.js 16 to 20, install `json-schema-to-typescript@16`.

## Usage

The installed command is `json2ts`. (Without installing, `npx json2ts` downloads an unrelated package.) It reads JSON and YAML files:

```sh
npx json2ts -i person.json -o person.d.ts   # one file
npx json2ts -i schemas/ -o types/           # a directory
npx json2ts -i schemas/ -o types.d.ts       # a directory, into one file
npx json2ts -i openapi.yaml -o api.ts       # an OpenAPI file
npx json2ts -i 'http://localhost:3000/openapi.json' -o api.ts   # a URL
```

To save these settings, run `npx json2ts init`. It creates a [config file](docs/cli.md#config-file):

```js
// json2ts.config.ts
import {defineConfig} from 'json-schema-to-typescript'

export default defineConfig({
  input: 'schemas',
  output: 'types',
  additionalProperties: false, // a typo in a property's name is an error
})
```

Then you can leave out the paths:

```sh
npx json2ts          # generate the types
npx json2ts --watch  # generate them again when a schema changes
npx json2ts --check  # fail if they don't match the schemas, for CI
```

If you use Vite, there is a [plugin](docs/cli.md#with-vite).

[From code](docs/api.md):

```js
import {compile, compileFromFile} from 'json-schema-to-typescript'

const fromFile = await compileFromFile('person.json')
const fromObject = await compile({type: 'string'}, 'Name')
```

## Check data

Types don't check the data that your program reads. With `--validators`, you also get [functions that do](docs/validators.md):

```sh
npx json2ts -i person.json -o person.ts --validators
```

```ts
import {Person} from './person.ts' // for tsc: './person.js'

const person = Person.parse(JSON.parse('{"name": "Ada"}')) // a Person, or an error that says what is wrong
```

## Options

By default, the types allow properties that the schema doesn't list, as JSON Schema does. To turn that off, pass `--no-additionalProperties`, or `{additionalProperties: false}` in code. See [all options](docs/options.md).

## Documentation

- [Command line](docs/cli.md): every way to run it, the config file, and the Vite plugin
- [API](docs/api.md): how to call it from code, in Node.js or a browser
- [Options](docs/options.md): how to change what it generates
- [Validators](docs/validators.md): how to check data while your program runs
- [OpenAPI](docs/openapi.md): types for the requests and responses of a web API
- [JSON Schema support](docs/json-schema.md): the type that each part of a schema becomes, and what json2ts ignores
- [Upgrading](docs/upgrading.md): how to move to version 18
- [Changelog](CHANGELOG.md)

## Alternatives

- If you write your schemas in TypeScript files, [json-schema-to-ts](https://github.com/ThomasAribart/json-schema-to-ts) gives you their types without generating files.
- If you have example data but no schema, or need another language than TypeScript, use [quicktype](https://github.com/glideapps/quicktype).

See the [comparison](docs/alternatives.md).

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

[CONTRIBUTING.md](CONTRIBUTING.md) explains how to run the tests, and [ARCHITECTURE.md](ARCHITECTURE.md) how the code works.
