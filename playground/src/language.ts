/** Whether a schema is to be read as YAML. Only an object or a boolean is a schema, so JSON is easy to tell */
export function isYAML(text: string): boolean {
  return !/^\s*([{[]|("([^"\\]|\\.)*"|true|false|null|-?\d+)\s*$|$)/.test(text)
}

/** Lays out JSON. (Not with `JSON.stringify`, which rounds long numbers and moves keys that look like numbers) */
export function formatJSON(text: string): string {
  let result = ''
  let depth = 0
  const newLine = () => '\n' + '  '.repeat(depth)
  const tokens = text.match(/"(?:[^"\\]|\\.)*"|[{}[\],:]|[^\s{}[\],:"]+/g) ?? []
  tokens.forEach((token, i) => {
    if (token === '}' || token === ']') {
      depth--
      result += /[{[]/.test(tokens[i - 1]!) && tokens[i - 1]!.length === 1 ? token : newLine() + token
      return
    }
    const isFirst = i > 0 && (tokens[i - 1] === '{' || tokens[i - 1] === '[')
    result += (isFirst ? newLine() : '') + token
    if (token === '{' || token === '[') {
      depth++
    } else if (token === ',') {
      result += newLine()
    } else if (token === ':') {
      result += ' '
    }
  })
  return result + '\n'
}
