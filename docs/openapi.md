# OpenAPI

An [OpenAPI](https://www.openapis.org) file describes a web API: its paths, and the data that you send and get back. To get types for all of it:

```sh
npx json-schema-to-typescript -i openapi.json -o api.ts
```

After you [install](../README.md#installation) the package, use `npx json2ts` instead. It reads OpenAPI 3.0, 3.1 and 3.2, as JSON or YAML. For example, this API has one request:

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
export type Pet = {
  name: string;
  age?: number;
};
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

Other clients for the types of [openapi-typescript](https://github.com/openapi-ts/openapi-typescript) work too.

## Check requests and responses

With `--validators`, you also get [functions that check data](validators.md): for each schema, and for the JSON of each request that has an `operationId`. (If you compile with `tsc`, import [`./api.js`](validators.md) instead.)

```ts
import {operations, Pet} from './api.ts'

const response = await fetch('https://example.com/pets/1')
const pet = operations.getPet.responses[200].content['application/json'].parse(await response.json())

if (Pet.is(pet)) {
  console.log(pet.name)
}
```

- The functions only check a `format`, such as `email` or `date-time`, if you pass `--validateFormats`.
- They require a property that is `required` and `readOnly` in requests too. OpenAPI only requires it in responses.
- They always require the property that a [`discriminator`](https://spec.openapis.org/oas/v3.1.1.html#discriminator-object) names, which tells several schemas apart.

## Switch from openapi-typescript

If you want the same output as before, use [openapi-typesafe](https://github.com/openapi-typesafe/openapi-typesafe), a fork of openapi-typescript. json2ts gives you slightly different types, and can also [check requests and responses](#check-requests-and-responses).

```sh
npm uninstall openapi-typescript
npm install --save-dev json-schema-to-typescript

# instead of: npx openapi-typescript openapi.yaml -o api.ts
npx json2ts -i openapi.yaml -o api.ts --ignoreMinAndMaxItems --removeOptionalIfDefaultExists
```

The input can also be [a URL](cli.md#a-schema-at-a-url), such as `http://localhost:3000/openapi.json`.

We ran both tools on the OpenAPI files of 2,636 real APIs, from GitHub and Stripe to Amazon ([how](https://github.com/bcherny/json-schema-to-typescript/blob/master/bench/compare/README.md#real-apis)):

| | json2ts 18.3.0 | openapi-typescript 7.13.0 |
|-|-|-|
| The tool fails | 0 | 2 |
| The types have errors | 0 | 27 |

The two flags keep the types close to what you had. Without them:

- A list with `"minItems": 1` becomes `[T, ...T[]]`, so TypeScript reports an empty list.
- A property with a `default` is optional, unless it is `required`.

These things differ even with the flags:

- An object without a list of properties, or with an empty one, is `{[k: string]: unknown}`, and not `Record<string, never>`.
- A response header that is a `$ref` is optional, unless the file says that it is `required`.
- You can import each schema by its name: `import type {Pet}`. That is the same type as `components['schemas']['Pet']`, so you don't need `--root-types`.
- If a schema lists the values of its [`discriminator`](https://spec.openapis.org/oas/v3.2.0.html#discriminator-object) property itself, such as `"dog"`, those are the type. So is the `x-ms-discriminator-value` that Azure's files have.
- `components['schemas']` doesn't have the schemas of other files that yours refers to. Import them by name.
- A `$ref` next to `type: "null"`, as [springdoc](https://springdoc.org) can write it, only allows `null`. For `Pet | null`, write `oneOf: [{$ref: …}, {type: "null"}]`.
- Callbacks have types.

| openapi-typescript | json2ts |
|-|-|
| `--additional-properties` | `--additionalProperties` |
| `--array-length` | leave out `--ignoreMinAndMaxItems` |
| `--default-non-nullable=false` | leave out `--removeOptionalIfDefaultExists` |
| `--enum` | `--inferStringEnumKeysFromValues --no-enableConstEnums`, for enums of strings |
| `--export-type` | leave it out |
| `--immutable` | `--readonly` |
| `--check` | `--check` |
| `redocly.yaml` | a [config file](cli.md#config-file) |
| `astToString(await openapiTS(file))` in a script | [`await compileFromFile(file)`](api.md) |
| `transform` | [`tsType`](json-schema.md#choose-the-type-yourself) in the file, or `--formatTypes.date-time=Date` |

The other options have no replacement yet.

## Good to know

Types and names:

- Unlike for other schemas, objects only allow the properties that the file lists. To change that, set [`additionalProperties`](options.md).
- Unlike for other schemas, each object is a `type` and not an `interface`. TypeScript only lets you pass a `type` where your code expects a `Record<string, unknown>`. To get interfaces, pass `--declarationStyle interface`.
- A type gets its name from the schema's key in `components.schemas`. The `title` becomes a comment.
- A schema that is only another name for a schema, or is only `true`, has no type to import. Use `components['schemas']['Alias']`.
- A [`tsType`](json-schema.md#choose-the-type-yourself) can only be [a simple type](validators.md#schemas-that-you-didnt-write).

Several files:

- Each OpenAPI file needs its own output. If you [write several inputs to one file](cli.md#many-schemas-one-output), you only get those schemas of an API that the other files refer to.
- If you use `--imports` for an API and other schemas together, also pass `--no-additionalProperties` or `--additionalProperties`. They only share types if both use the same setting.
- If your own schema refers to one in an OpenAPI file that you don't compile, `json2ts` treats that one like [any other schema](json-schema.md).

For OpenAPI 2, or Swagger, `npx json2ts -i swagger.json` gives you types for the schemas only. For the requests too, first [convert the file to OpenAPI 3](https://github.com/swagger-api/swagger-converter).
