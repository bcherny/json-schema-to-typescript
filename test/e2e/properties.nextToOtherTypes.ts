// `properties` without a `type` are read as an object, and `items` as an array, but a schema that names other types has
// those too: https://json-schema.org/draft/2020-12/json-schema-core#section-7.6.1
const a = {a: {type: 'string'}}
const properties = () => ({properties: a})
const maybe = {$ref: '#/definitions/Maybe'}

export const input = {
  title: 'Next',
  type: 'object',
  properties: {
    anyOf: {...properties(), anyOf: [{type: 'string'}, {type: 'object'}]},
    oneOf: {...properties(), oneOf: [{type: 'string'}, {properties: {b: {type: 'number'}}}]},
    allOf: {...properties(), allOf: [{type: ['string', 'object']}]},
    enum: {...properties(), enum: ['x', {a: 'y'}]},
    default: {...properties(), default: 'x'},
    items: {...properties(), items: {type: 'string'}},
    itemsAnyOf: {items: {type: 'string'}, anyOf: [{type: 'string'}, {type: 'array'}]},
    onlyOthers: {...properties(), allOf: [{type: 'string'}]},
    // as in GitLab's CI schema
    closed: {anyOf: [{type: 'object'}, {type: 'array'}], ...properties(), additionalProperties: false},
    // the type is in a schema that goes with it
    ref: {...maybe, ...properties()},
    twoRefs: {allOf: [maybe, {$ref: '#/definitions/Base'}]},
    refAndAnyOf: {allOf: [maybe], anyOf: [{required: ['a']}, {required: ['b']}]},
    typeAndAllOf: {type: ['string', 'object'], allOf: [{$ref: '#/definitions/Base'}]},
    typeAndAnyOf: {type: ['string', 'object'], anyOf: [{type: 'string'}, properties()]},
    // `required` is for the objects among them only
    required: {allOf: [maybe, {$ref: '#/definitions/Base'}], required: ['a', 'b']},
    requiredOfList: {type: ['object', 'null'], allOf: [{$ref: '#/definitions/Base'}], required: ['b']},
    requiredOfBranches: {anyOf: [maybe, {$ref: '#/definitions/Base'}], required: ['a', 'b']},
    requiredFlag: {...properties(), enum: ['x', {a: 'y'}], required: true},
    // a member that allows any type, and one with a name
    anyMember: {type: ['string', 'number'], anyOf: [{anyOf: [{type: 'string'}, {minLength: 1}]}, {const: 1}]},
    namedMember: {type: ['object', 'null'], anyOf: [{$ref: '#/definitions/Named'}, {type: 'object'}]},
    // `null` is in the enum
    nullInEnum: {...properties(), anyOf: [{$ref: '#/definitions/Letter'}, {type: 'object'}]},
    // a type next to an `allOf` is not all there is to a member
    color: {
      type: ['string', 'null'],
      anyOf: [{type: 'string', allOf: [{$ref: '#/definitions/Color'}]}, {type: 'null'}],
    },
    requiredNextToItems: {allOf: [{$ref: '#/definitions/ListOrMap'}], required: ['a']},
    // a required property that is declared nowhere is left out: objects aren't all there is
    requiredUndeclared: {allOf: [maybe, {$ref: '#/definitions/Base'}], required: ['a', 'z']},
    // the `null` is not for each member
    nullable: {type: 'object', nullable: true, ...properties(), allOf: [{$ref: '#/definitions/Base'}], required: ['b']},
    // the items stay strings
    itemsAndAllOf: {type: ['array', 'object'], items: {type: 'string'}, allOf: [{$ref: '#/definitions/Base'}]},
    // one union for all members, not one for each
    severalMembers: {type: ['object', 'string'], allOf: [{$ref: '#/definitions/Base'}, properties()]},
    // these say nothing of other types
    alone: properties(),
    objects: {...properties(), anyOf: [{required: ['a']}, {properties: {b: {type: 'number'}}}]},
    nullDefault: {...properties(), default: null},
    listDefault: {...properties(), default: []},
  },
  additionalProperties: false,
  definitions: {
    Color: {enum: ['red', 'blue']},
    Base: {properties: {b: {type: 'number'}}},
    Letter: {type: ['string', 'null'], enum: ['a', null]},
    ListOrMap: {type: ['array', 'object'], items: {type: 'string'}, properties: a},
    Named: {type: 'object', properties: a},
    Maybe: {type: ['object', 'null'], properties: a},
  },
}
