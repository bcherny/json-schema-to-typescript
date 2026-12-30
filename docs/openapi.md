# OpenAPI

An [OpenAPI](https://www.openapis.org) file describes a web API: its paths, and the data that you send and get back. This generates types for all of it:

```sh
npx json-schema-to-typescript -i openapi.json -o api.ts
```

After you [install](../README.md#installation) the package, use `npx json2ts` instead. It reads OpenAPI 3.0, 3.1 and 3.2, as JSON or YAML, in one file or several.

For example, this API has one request, which gets a pet by its id:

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

Each schema becomes a type:

```ts
export interface Pet {
  name: string;
  age?: number;
}
```

The output also has three types for the API itself:

- `paths` has every request by its path: `paths['/pets/{id}']['get']`.
- `operations` has the same requests by their `operationId`: `operations['getPet']`.
- `components` has the parts that several requests share, such as the schemas.

## Call the API

With [openapi-fetch](https://openapi-ts.dev/openapi-fetch/), TypeScript checks the path and the parameters of each request, and knows the type of the response:

```ts
import createClient from 'openapi-fetch'
import type {paths} from './api.js'

const client = createClient<paths>({baseUrl: 'https://example.com'})
const {data, error} = await client.GET('/pets/{id}', {params: {path: {id: '1'}}})
console.log(data?.name)
```

Clients for the types of [openapi-typescript](https://github.com/openapi-ts/openapi-typescript) work too, because these types have the same structure.

## Check requests and responses

A server can send something else than its OpenAPI file says. To find out, pass `--validators`. The output then also has [functions that check data](validators.md): for each schema, and for the JSON that each request sends and gets, if the request has an `operationId`. This is experimental.

```ts
import {operations, Pet} from './api.js'

const response = await fetch('https://example.com/pets/1')
const pet = operations.getPet.responses[200].content['application/json'].parse(await response.json())

if (Pet.is(pet)) {
  console.log(pet.name)
}
```

- The functions only check a `format`, such as `email` or `date-time`, if you pass `--validateFormats`. Off is the default [in OpenAPI](https://spec.openapis.org/oas/v3.2.0.html#data-type-format).
- If a property is both `required` and `readOnly`, OpenAPI only requires it in responses. The functions require it in requests too.
- A [`discriminator`](https://spec.openapis.org/oas/v3.1.1.html#discriminator-object) names the property that tells several schemas apart. The functions always require that property, even if the file doesn't.

## Switch from openapi-typescript

Replace the package, and generate the file again with the new command:

```sh
npm uninstall openapi-typescript
npm install --save-dev json-schema-to-typescript

# instead of: npx openapi-typescript openapi.yaml -o api.ts
npx json2ts -i openapi.yaml -o api.ts --ignoreMinAndMaxItems --removeOptionalIfDefaultExists
```

The two flags keep the types close to what you had. Without them, the types follow the file more closely:

- A list with `"minItems": 1` becomes `[T, ...T[]]`, so TypeScript reports an empty list.
- A property with a `default` is optional, unless it is `required`.

Some things are different even with the flags:

- Response headers are optional, unless the file says that they are `required`.
- You can import each schema by its name: `import type {Pet}`. That is the same type as `components['schemas']['Pet']`, so you don't need `--root-types`.
- If a schema lists the values of its [`discriminator`](https://spec.openapis.org/oas/v3.2.0.html#discriminator-object) property itself, such as `"dog"`, those are the type.
- Callbacks have types.

These are the options to use instead of the old ones:

| openapi-typescript | json2ts |
|-|-|
| `--additional-properties` | `--additionalProperties` |
| `--array-length` | leave out `--ignoreMinAndMaxItems` |
| `--default-non-nullable=false` | leave out `--removeOptionalIfDefaultExists` |
| `--enum` | `--inferStringEnumKeysFromValues` |
| `--export-type` | `--declarationStyle type` |
| `--immutable` | `--readonly` |
| `--check` | `--check` |
| `redocly.yaml` | a [config file](cli.md#config-file) |
| `transform` | [`tsType`](json-schema.md#choose-the-type-yourself) in the file, or `--formatTypes.date-time=Date` |

The other options, such as `--read-write-markers`, `--exclude-deprecated` and `--path-params-as-types`, have no replacement yet.

## Good to know

Types and names:

- Objects only allow the properties that the file lists, so that TypeScript finds typos. For other schemas it is the other way around. To change that, use the option [`additionalProperties`](options.md).
- A type gets its name from the schema's key in `components.schemas`. The `title` becomes a comment.
- A schema that is only another name for a schema, or is only `true`, has no type to import. Use `components['schemas']['Alias']`.
- With `--inferStringEnumKeysFromValues`, the `discriminator` property gets a separate enum in each schema.
- A [`tsType`](json-schema.md#choose-the-type-yourself) can only be [a simple type](validators.md#schemas-that-you-didnt-write), because OpenAPI files often come from somebody else.

Several files:

- Each OpenAPI file needs its own output. If you [write several inputs to one file](cli.md#many-schemas-one-output), you only get those schemas of an API that the other files refer to.
- If you use `--imports` for an API and other schemas together, also pass `--no-additionalProperties` or `--additionalProperties`. They only share types if both use the same setting. If one file imports a schema from another, the type ignores the `discriminator`s that mention it.
- If your own schema refers to one in an OpenAPI file that you don't compile, `json2ts` treats that one like [any other schema](json-schema.md).

For OpenAPI 2, or Swagger, `npx json2ts -i swagger.json --unreachableDefinitions` gives you types for the schemas only. For the requests too, first [convert the file to OpenAPI 3](https://github.com/swagger-api/swagger-converter).
