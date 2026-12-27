import {createCompiler} from './compiler'
import {createInput, createOutput} from './editors'
import {EXAMPLES} from './examples'
import {isYAML} from './language'
import {fromHash, State, toHash} from './link'
import {Option, Options, OPTIONS, toCommand, Value} from './options'
import type {Response} from './protocol'

declare const COMMIT: string
declare const VERSION: string

const REPOSITORY = 'https://github.com/bcherny/json-schema-to-typescript'

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T
const picker = $<HTMLSelectElement>('example')

let options: Options = {}
/** The example that is shown, until it is edited */
let example: {id: string; schema: string} | undefined
/** The sites that `$ref`s may download from. Not in the link, so that a link can't allow any */
let hosts: string[] = []
/** Whether what comes next is another schema, rather than an edit */
let isNew = true
/** What to say about the link, until the first edit */
let notice: string | undefined
/** The hash that the page wrote itself */
let ownHash: string | undefined

const input = createInput($('input'), update)
const output = createOutput($('output'))
const compile = createCompiler(show)

function update() {
  const text = input.text()
  if (example && text !== example.schema) {
    example = undefined
  }
  picker.value = example?.id ?? ''
  $('format').hidden = isYAML(text)
  $('command').textContent = toCommand(options, isYAML(text))
  compile(text, options, hosts)
  saveLater()
}

function show(response: Response) {
  const problem = 'problem' in response ? response.problem : undefined
  input.mark(problem)
  if (!isNew) {
    notice = undefined
  }
  $('problem').hidden = !problem && !notice
  $('message').textContent = problem?.message ?? notice ?? ''
  const host = problem?.host
  $('allow').hidden = !host
  $('output').classList.toggle('stale', Boolean(problem))
  $('time').textContent = 'ms' in response ? duration(response.ms) : ''
  if (host) {
    $('allow').textContent = `Allow downloads from ${host}`
    $('allow').onclick = () => {
      hosts = [...hosts, host]
      update()
    }
  }
  if ('typescript' in response) {
    output.setText(response.typescript, !isNew)
    isNew = false
  } else if (isNew) {
    output.setText('', false) // (what is there belongs to another schema)
  }
  linkOut()
}

function duration(ms: number): string {
  return ms < 1 ? 'in under 1 ms' : ms < 1000 ? `in ${Math.round(ms)} ms` : `in ${(ms / 1000).toFixed(1)} s`
}

/** The links to other sites. What they need goes along only when they are clicked */
function linkOut() {
  const typescript = output.text()
  const canTry = typescript && typescript.length < 100_000 && !$('output').classList.contains('stale')
  const link = $<HTMLAnchorElement>('typescript-playground')
  link.hidden = !canTry
  if (canTry) {
    link.href = `https://www.typescriptlang.org/play#src=${encodeURIComponent(typescript)}`
  }
}

$('report').addEventListener('click', event => {
  const fields = {
    playground: location.href,
    schema: input.text(),
    invocation: toCommand(options, isYAML(input.text())),
    actual: $('problem').hidden ? output.text() : $('message').textContent!,
    version: `${VERSION} (${COMMIT})`,
    node: 'Browser playground',
  }
  const url = (fields: Record<string, string>) =>
    `${REPOSITORY}/issues/new?${new URLSearchParams({template: 'bug.yml', ...fields})}`
  // GitHub refuses addresses over 8 KB. The link to the playground has all the rest in it
  const {schema: _, actual: __, ...short} = fields
  const {playground: ___, ...shortest} = short
  const fitting = [fields, short, shortest].map(url).find(_ => _.length < 8000)
  ;(event.currentTarget as HTMLAnchorElement).href = fitting ?? `${REPOSITORY}/issues/new?template=bug.yml`
})

// The address

let saveTimer: ReturnType<typeof setTimeout> | undefined

/** (Browsers allow only so many changes of the address in a row) */
function saveLater() {
  clearTimeout(saveTimer)
  saveTimer = setTimeout(save, 300)
}

async function save() {
  clearTimeout(saveTimer)
  const text = input.text()
  const hash = await toHash({...(example ? {example: example.id} : {schema: text}), options})
  if (text === input.text()) {
    ownHash = hash
    history.replaceState(null, '', hash)
  }
}

async function load() {
  if (location.hash === ownHash) {
    return
  }
  let state: State | undefined
  let warning: string | undefined
  try {
    state = await fromHash(location.hash)
  } catch {
    warning = 'This link is damaged or cut off, so here is an example instead.'
  }
  await open(state ?? {example: EXAMPLES[0]!.id, options: {}}, warning)
}

async function open(state: State, warning?: string) {
  notice = warning
  options = state.options
  hosts = []
  isNew = true
  let {schema} = state
  if (schema === undefined) {
    const known = EXAMPLES.find(_ => _.id === state.example) ?? EXAMPLES[0]!
    schema = await (await fetch(`examples/${known.id}.json?v=${COMMIT}`)).text()
    example = {id: known.id, schema}
  } else {
    example = undefined
  }
  showOptions()
  input.setText(schema)
}

// The controls

picker.append(
  new globalThis.Option('Your own schema', ''),
  ...EXAMPLES.map(({id, label}) => new globalThis.Option(`Example: ${label}`, id)),
)
picker.addEventListener('change', () => {
  if (picker.value) {
    open({example: picker.value, options})
  } else {
    picker.value = example?.id ?? ''
  }
})

$('format').addEventListener('click', () => {
  let schema: unknown
  try {
    schema = JSON.parse(input.text())
  } catch {
    return // (the page says already what is wrong with it)
  }
  input.setText(JSON.stringify(schema, null, 2) + '\n', true)
})

const controls = OPTIONS.map(option => {
  const control = createControl(option)
  const label = document.createElement('label')
  const text = document.createElement('span')
  text.textContent = option.label
  label.title = option.key
  label.append(text, control.element)
  $('controls').append(label)
  control.element.addEventListener('change', () => {
    const value = control.get()
    const {[option.key]: _, ...others} = options
    options = value === undefined || value === option.default ? others : {...others, [option.key]: value}
    update()
  })
  return {option, control}
})

function createControl({key, default: standard, choices}: Option): {
  element: HTMLElement
  get(): Value | undefined
  set(value: Value): void
} {
  if (choices) {
    const element = document.createElement('select')
    element.append(...choices.map(_ => new globalThis.Option(_, _)))
    return {element, get: () => element.value, set: value => (element.value = String(value))}
  }
  const element = document.createElement('input')
  element.id = `option-${key}`
  if (typeof standard === 'number') {
    Object.assign(element, {type: 'number', min: '-1', max: '999'})
    return {
      element,
      get: () => (element.value && element.checkValidity() ? element.valueAsNumber : undefined),
      set: value => (element.value = String(value)),
    }
  }
  element.type = 'checkbox'
  return {element, get: () => element.checked, set: value => (element.checked = Boolean(value))}
}

function showOptions() {
  for (const {option, control} of controls) {
    control.set(options[option.key] ?? option.default)
  }
}

$('reset').addEventListener('click', () => {
  options = {}
  showOptions()
  update()
})
$('options').addEventListener('submit', event => event.preventDefault())

function copyOnClick(id: string, text: () => string | Promise<string>) {
  const button = $(id)
  const label = button.textContent
  button.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(await text())
      button.textContent = 'Copied'
    } catch {
      button.textContent = 'Not allowed'
    }
    setTimeout(() => (button.textContent = label), 1500)
  })
}
copyOnClick('copy', () => output.text())
copyOnClick('copy-command', () => $('command').textContent!)
copyOnClick('share', async () => {
  await save()
  return location.href
})

$('version').textContent = VERSION
addEventListener('hashchange', load)
load()
