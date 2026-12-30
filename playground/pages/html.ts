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

/** The code as HTML, in the colors of the editors. Each line says how far it is indented, for where it wraps */
export function highlight(code: string, language: string): string {
  // (JSON has no comments, but the docs put the file's name in one)
  const [name] = language === 'json' ? (/^\/\/ .*\n/.exec(code) ?? ['']) : ['']
  const lines = code.split('\n')
  let html = name && `<span class="c-quiet">${escape(name.trimEnd())}</span>\n`
  code = code.slice(name.length)
  const parser = LANGUAGES[language]?.parser
  if (parser) {
    highlightCode(
      code,
      parser.parse(code),
      colors,
      (text, classes) => (html += classes ? `<span class="${classes}">${escape(text)}</span>` : escape(text)),
      () => (html += '\n'),
    )
  } else {
    html += escape(code)
  }
  return html
    .split('\n')
    .map((line, i, {length}) => {
      const indent = Math.min(/^ */.exec(lines[i]!)![0].length, 16)
      return `<span class="line"${indent ? ` style="--indent: ${indent}"` : ''}>${line}${i < length - 1 ? '\n' : ''}</span>`
    })
    .join('')
}
