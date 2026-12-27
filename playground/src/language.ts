/** Whether a schema is to be read as YAML. Only an object or a boolean is a schema, so JSON is easy to tell */
export function isYAML(text: string): boolean {
  return !/^\s*([{["]|(true|false|null|-?\d+)\s*$|$)/.test(text)
}
