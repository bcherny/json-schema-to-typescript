import {toHash} from '../src/link'
import {OPTIONS, type Options} from '../src/options'
import type {ExampleRequest} from '../src/protocol'
import {escape, highlight} from './html'
import type {Run} from './worker'

/** An example to edit in place. src/live.ts brings it to life */
export interface Live extends ExampleRequest {
  /** An option to switch on and off, with what it is when it is on */
  toggle?: {key: string; value: unknown}
  /** The path of the data, if there is any */
  dataFile?: string
  /** Whether the page shows the command, and so the options, by itself */
  hasCommand?: boolean
  /** What to call the output, if not "TypeScript" */
  outputName?: string
  /** Edits to try: what each replaces */
  edits?: {label: string; from: string; to: string}[]
  /** The page's way to the site's root */
  root: string
}

/** The HTML of an example, with the output that it has before any edit */
export async function renderLive(live: Live, run: Run): Promise<string> {
  const {files, outputs, mode, options, data, dataFile, toggle, edits, hasCommand, outputName, root} = live
  const {outputs: compiled, check} = await run({files, outputs, mode, options: withToggle(live), data})
  const names = Object.keys(files)
  const language = (path: string) => (/\.ya?ml$/.test(path) ? 'yaml' : 'json')
  const isAPI = /"?openapi"?:/.test(files[names[0]!]!)
  const isSingle = names.length === 1 && data === undefined
  const label = (text: string) => `<p class="label">${escape(text)}</p>`
  const pane = (kind: string, path: string, name: string, code: string, language: string) =>
    `<div class="pane ${kind}" data-file="${escape(path)}">${label(name)}<pre>${highlight(code.trimEnd(), language)}</pre></div>`
  const schemas = names
    .map(_ =>
      pane('input', _, isSingle && !outputName ? (isAPI ? 'OpenAPI' : 'JSON Schema') : _, files[_]!, language(_)),
    )
    .join('')
  const buttons = (edits ?? [])
    .map(
      ({label, from, to}) =>
        `<label class="toggle"><input type="checkbox" autocomplete="off" data-from="${escape(from)}" data-to="${escape(to)}"> ${escape(label)}</label>`,
    )
    .join('')
  // (what an API's output starts with says little: long lists of what a path doesn't have)
  const show = isAPI
    ? /^export interface (?!paths|webhooks|components).*/m.exec(compiled[outputs[0]!]!)?.[0]
    : undefined
  const config = escape(JSON.stringify({outputs, mode, options, toggle, show}))
  const flags = toFlags(options)
  const bar =
    (toggle
      ? `<label class="toggle option"><input type="checkbox" autocomplete="off" checked> <code>${escape(toFlag(toggle.key, toggle.value))}</code></label>`
      : '') + (flags && !check && !hasCommand ? `<span class="flags">With <code>${escape(flags)}</code></span>` : '')
  const playground = await playgroundLink(live)
  return `<div class="live${data === undefined ? '' : ' with-data'}" data-example="${config}">
${buttons && `<div class="bar edits">${buttons}</div>`}
${bar && `<div class="bar">${bar}</div>`}
<div class="panes">
<section class="schema" aria-label="${isAPI ? 'OpenAPI' : 'JSON Schema'}">
<div class="actions"><button type="button" class="reset" hidden>Reset</button></div>
${schemas}
</section>
${
  data === undefined
    ? ''
    : `<section class="data" aria-label="Data">${pane('input data', dataFile!, dataFile!, data, 'json')}</section>`
}
<section class="types" aria-label="${check ? 'Result' : 'TypeScript'}">
${playground ? `<div class="actions"><a class="open" href="${root}playground/${escape(playground)}">Open in playground</a></div>` : ''}
${
  check
    ? `<div class="result" role="status"><p class="label call">${escape(check.type)}.parse(data)</p><pre>${escape(check.error ?? '')}</pre></div>`
    : outputs.map(_ => pane('output', _, outputName ?? (isSingle ? 'TypeScript' : _), compiled[_]!, 'ts')).join('')
}
<div class="problem" role="status" hidden></div>
</section>
</div>
</div>`
}

function withToggle({options, toggle}: Live): Record<string, unknown> {
  return toggle ? {...options, [toggle.key]: toggle.value} : options
}

/** An option as the command line takes it */
function toFlag(key: string, value: unknown): string {
  if (typeof value === 'object' && value !== null) {
    return Object.entries(value)
      .map(([name, _]) => toFlag(`${key}.${name}`, _))
      .join(' ')
  }
  if (typeof value === 'boolean') {
    return value ? `--${key}` : `--no-${key}`
  }
  return `--${key}=${/[\s*]/.test(String(value)) ? JSON.stringify(value) : value}`
}

const toFlags = (options: Record<string, unknown>) =>
  Object.entries(options)
    .map(([key, _]) => toFlag(key, _))
    .join(' ')

/** Undefined if the playground can't show it */
async function playgroundLink(live: Live): Promise<string | undefined> {
  const schemas = Object.values(live.files)
  if (schemas.length > 1) {
    return undefined
  }
  const options: Options = {}
  for (const [key, value] of Object.entries(withToggle(live))) {
    const flat = key === 'style' ? Object.entries(value as object).map(([_, v]) => [`style.${_}`, v]) : [[key, value]]
    for (const [name, _] of flat) {
      if (!OPTIONS.some(({key}) => key === name)) {
        return undefined
      }
      options[name] = _
    }
  }
  return toHash({schema: schemas[0], options})
}
