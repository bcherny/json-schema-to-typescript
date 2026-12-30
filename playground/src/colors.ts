import {tagHighlighter, tags} from '@lezer/highlight'

/** The colors of code, as classes for base.css: the same in the editors and in what the pages have before those are there */
export const colors = tagHighlighter([
  {tag: [tags.propertyName, tags.typeName, tags.definition(tags.typeName)], class: 'c-key'},
  {tag: [tags.string, tags.special(tags.string)], class: 'c-string'},
  {tag: [tags.keyword, tags.number, tags.bool, tags.null, tags.modifier], class: 'c-value'},
  {tag: tags.comment, class: 'c-quiet'},
])
