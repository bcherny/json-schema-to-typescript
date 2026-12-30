# OpenAPI

An [OpenAPI](https://www.openapis.org) document describes a web API. Pass one, and you get types for its paths, parameters, requests and responses:

```sh
npx json-schema-to-typescript -i openapi.json -o api.ts
```

That works without installing anything. Once you have [installed](../README.md#installation) the package, its command is `npx json2ts`.

It works with OpenAPI 3.0, 3.1 and 3.2, in JSON or YAML, also if it is split into several files. For this document:

```json
{
  "openapi": "3.1.1",
  "info": {"title": "Pets", "version": "1.0.0"},
  "paths": {
    "/pets/{id}": {
      "get": {
        "operationId": "getPet",
        "parameters": [{"name": "id", "in": "path", "required": true, "schema": {"type": "string"}}],
        "responses": {
          "200": {
            "description": "The pet",
            "content": {"application/json": {"schema": {"$ref": "#/components/schemas/Pet"}}}
          }
        }
      }
    }
  },
  "components": {
    "schemas": {
      "Pet": {"type": "object", "required": ["name"], "properties": {"name": {"type": "string"}, "age": {"type": "integer"}}}
    }
  }
}
```

The output has a type for each schema:

```ts
export interface Pet {
  name: string;
  age?: number;
}
```

The rest is in three more types: `paths['/pets/{id}']['get']`, the same as `operations['getPet']` by its `operationId`, and `components`, with the parts that others refer to.

## Call the API

The types have the same shape as those of [openapi-typescript](https://github.com/openapi-ts/openapi-typescript), so its clients work with them. For example, [openapi-fetch](https://openapi-ts.dev/openapi-fetch/):

```ts
import createClient from 'openapi-fetch'
import type {paths} from './api.js'

const client = createClient<paths>({baseUrl: 'https://example.com'})
const {data, error} = await client.GET('/pets/{id}', {params: {path: {id: '1'}}})
console.log(data?.name)
```

## Check requests and responses

Types can't tell whether a server sends what it says it does. With `--validators`, which is experimental, the output also has [code that checks it](validators.md), for each schema and for each JSON body of an operation that has an `operationId`:

```ts
import {operations, Pet} from './api.js'

const response = await fetch('https://example.com/pets/1')
const pet = operations.getPet.responses[200].content['application/json'].parse(await response.json())

if (Pet.is(pet)) {
  console.log(pet.name)
}
```

A `format`, such as `email` or `date-time`, isn't checked unless you pass `--validateFormats`. [OpenAPI says](https://spec.openapis.org/oas/v3.2.0.html#data-type-format) that it is off by default, and a response with an odd date is mostly still one that you can use.

A schema that is `required` and `readOnly` is asked for in requests too, although only responses have to have it.

The property that a [`discriminator`](https://spec.openapis.org/oas/v3.1.1.html#discriminator-object) names is asked for even if the document doesn't say that it is `required`, since OpenAPI needs it to tell the schemas apart.

## Switch from openapi-typescript

Replace the package and the command, and generate the file again:

```sh
npm uninstall openapi-typescript
npm install --save-dev json-schema-to-typescript

npx openapi-typescript openapi.yaml -o api.ts   # before
npx json2ts -i openapi.yaml -o api.ts --ignoreMinAndMaxItems --removeOptionalIfDefaultExists
```

The two flags make the types like the old ones. Without them, they follow the document more closely:

- **`minItems` and `maxItems`:** a list with `"minItems": 1` is a `[T, ...T[]]`, so TypeScript finds an empty one.
- **`default`:** a property that has one can be missing, unless it is `required`.

These differ either way:

- **Response headers** are optional, unless the document says that they are `required`.
- **Schemas** are also types of their own: `import type {Pet}` does the same as `components['schemas']['Pet']`. There is no need for `--root-types`.
- **[Discriminators](https://spec.openapis.org/oas/v3.2.0.html#discriminator-object)** don't replace what a schema says itself. If its `type` can only be `"dog"`, then that is its type.
- **Callbacks** have types.

| openapi-typescript | here |
|-|-|
| `--additional-properties` | `--additionalProperties` |
| `--array-length` | on, unless you pass `--ignoreMinAndMaxItems` |
| `--default-non-nullable=false` | leave out `--removeOptionalIfDefaultExists` |
| `--enum` | `--inferStringEnumKeysFromValues` |
| `--export-type` | `--declarationStyle type` |
| `--immutable` | `--readonly` |
| `--check` | `--check` |
| `redocly.yaml`, for several APIs | a [config file](cli.md#config-file) |
| `transform`, in code | [`tsType`](json-schema.md#choose-the-type-yourself) in the document, or `--formatTypes.date-time=Date` |

Its other options have no counterpart yet, such as `--read-write-markers`, `--exclude-deprecated` and `--path-params-as-types`.

## Good to know

- Objects don't get an index signature (`[k: string]: unknown`) unless the document asks for one, so that TypeScript finds typos. For other schemas, that is [an option](options.md).
- A schema gets its name from its key in `components.schemas`. Its `title` becomes a comment.
- An API that only others refer to isn't read as one: its schemas keep the names and types that they have there [without OpenAPI](options.md).
- A schema that is only another name for one, or only `true`, has no type of its own. Use `components['schemas']['Alias']`.
- With `--inferStringEnumKeysFromValues`, a discriminator gets an enum of its own in each schema.
- With `--imports`, an API and the schemas next to it only share types if they are compiled with the same `additionalProperties`. So pass `--no-additionalProperties` or `--additionalProperties` for both. A discriminator has no say in the types of a schema that is imported.
- When you pass an OpenAPI document, a [`tsType`](json-schema.md#choose-the-type-yourself) in it, or in what it refers to, can only be [a simple type](validators.md#schemas-that-you-didnt-write), as such documents often come from somebody else. An API that only your own schemas refer to has no such limit.
- Each API needs an output of its own. With [several inputs in one output](cli.md#many-schemas-one-output), only the schemas are there that another file refers to.
- For OpenAPI 2 (Swagger), `npx json2ts -i swagger.json --unreachableDefinitions` types the schemas, but not the paths. To get those, [convert it to OpenAPI 3](https://github.com/swagger-api/swagger-converter) first.
