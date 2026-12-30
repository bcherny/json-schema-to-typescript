# Validators

TypeScript doesn't check the data that your program reads from a file or an API. With `--validators`, you also get functions that do. (This is experimental: the generated code may change in a minor version.)

For this schema:

```json
// person.json
{
  "title": "Person",
  "type": "object",
  "properties": {
    "name": {"type": "string"},
    "age": {"type": "integer"},
    "hairColor": {"enum": ["black", "brown", "blue"]}
  },
  "required": ["name"],
  "additionalProperties": false
}
```

run:

```sh
npx json2ts -i person.json -o person.ts --validators
```

(In a [config file](cli.md#config-file) or in code, set `validators: true`.) The output has to be a `.ts` file, because a `.d.ts` file can't contain code. It needs no other packages.

`Person` is then both the type and an object with functions:

```ts
import {readFileSync} from 'node:fs'
import {Person} from './person.js'

const data: unknown = JSON.parse(readFileSync('ada.json', 'utf8'))

const person = Person.parse(data) // returns the data as a Person, or throws an error
if (Person.is(data)) {
  console.log(data.name) // data is a Person here
}
for (const {path, message} of Person.errors(data)) {
  console.log(path, message) // ['age'] 'must be an integer'
}
```

For this data, `Person.parse` throws an error that lists every mistake. The error's `issues` has the same list.

```json
// ada.json
{"age": 36.5, "hairColor": "red"}
```

```
ValidationError: Not a valid Person:
- name is required
- age must be an integer
- hairColor must be one of "black", "brown", "blue"
```

Libraries that support [Standard Schema](https://standardschema.dev), such as tRPC and TanStack Form, accept `Person` as it is.

## Where the type and the check can differ

The functions check exactly what the schema says. In three cases, the type says something else:

- The schema has `properties` but no `"type": "object"`. Add it, or a string or `null` is [valid](https://json-schema.org/understanding-json-schema/reference/object) too.
- [`tsType`](json-schema.md#choose-the-type-yourself) or [`formatTypes`](options.md) makes a date a `Date`. The functions don't convert data, so it is still a string.
- The option `additionalProperties: false` only changes the types. To reject extra properties, write `"additionalProperties": false` in the schema.

## Formats

A schema can say that a string has a `format`. The functions check these: `date`, `date-time`, `time`, `email`, `uri` and `uuid`. Times need a time zone, as in `2026-12-30T12:00:00Z` ([RFC 3339](https://www.rfc-editor.org/rfc/rfc3339#section-5.6)). For any other format, write a `pattern` in the schema.

By default, they don't check formats in [OpenAPI](openapi.md#check-requests-and-responses) files, or if `$schema` is draft 2019-09 or later, as [the specification](https://json-schema.org/draft/2020-12/json-schema-validation#section-7.2.1) asks. With `--validateFormats`, they always do, and with `--no-validateFormats` never.

## Schemas that you didn't write

A schema can't add code to the output. So a [`tsType`](json-schema.md#choose-the-type-yourself) can only be a simple type, such as `Map<string, Date>` or `import('./my-types').MyType`. Anything else is an error, and so is a comment in it.

Some regular expressions in a `pattern` are very slow for certain texts, such as `^(a+)+$`. Add a `maxLength` next to those. The functions check that first.

## Limitations

- You can't combine `--validators` with `--imports`, or with [one output for many schemas](cli.md#many-schemas-one-output).
- TypeScript enums (from [`tsEnumNames`](json-schema.md#choose-the-type-yourself)) get no functions, because the enum already uses the name. Types that contain an enum do get them.
- A type gets no functions if it stands for several schemas that allow different values, such as two strings of which one has a `pattern`. A comment in the output says so.
- A schema that only refers to itself, such as `{"anyOf": [{"$ref": "#"}]}`, is an error.
