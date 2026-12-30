import {jsonLanguage} from '@codemirror/lang-json'
import {typescriptLanguage} from '@codemirror/lang-javascript'
import {yamlLanguage} from '@codemirror/lang-yaml'
import {highlightCode} from '@lezer/highlight'
import {colors} from '../src/colors'

export const escape = (text: string) =>
  text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')

const LANGUAGES: Record<string, {parser: {parse(text: string): Parameters<typeof highlightCode>[1]}}> = {
  json: jsonLanguage,
  yaml: yamlLanguage,
  ts: typescriptLanguage,
  js: typescriptLanguage,
}

/** The code as HTML, in the colors of the editors */
export function highlight(code: string, language: string): string {
  const parser = LANGUAGES[language]?.parser
  if (!parser) {
    return escape(code)
  }
  let html = ''
  highlightCode(
    code,
    parser.parse(code),
    colors,
    (text, classes) => (html += classes ? `<span class="${classes}">${escape(text)}</span>` : escape(text)),
    () => (html += '\n'),
  )
  return html
}
