// `maxItems: 4` is a union of tuples that has the items 10 times, so they are declared once, under a name
export const input = {
  title: 'Person',
  type: 'object',
  properties: {
    friends: {
      description: 'The closest ones',
      type: 'array',
      maxItems: 4,
      items: {
        description: 'Someone else',
        type: 'object',
        properties: {
          name: {type: 'string'},
          links: {
            type: 'array',
            minItems: 2,
            items: {type: 'object', properties: {url: {type: 'string'}}, required: ['url']},
          },
        },
        additionalProperties: false,
      },
    },
    languages: {type: 'array', maxItems: 3, items: {enum: ['Dutch', 'English', 'French', 'Spanish']}},
    nicknames: {type: 'array', maxItems: 3, items: {type: 'string'}},
  },
  additionalProperties: false,
}
