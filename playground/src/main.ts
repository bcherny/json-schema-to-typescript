import {createCompiler} from './compiler'
import {createInput, createOutput} from './editors'
import {EXAMPLES} from './examples'
import {formatJSON, isYAML} from './language'
import {fromHash, State, toHash, TooLarge} from './link'
import {Option, Options, OPTIONS, toCommand, Value} from './options'
import type {Problem, Response} from './protocol'

declare const COMMIT: string
declare const VERSION: string

/** The page's address, which GitHub redirects to `REDIRECTED`, over http */
const ADDRESS = 'https://bcherny.github.io/json-schema-to-typescript/'
const REDIRECTED = 'borischerny.com'
const REPOSITORY = 'https://github.com/bcherny/json-schema-to-typescript'

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T
const picker = $<HTMLSelectElement>('example')

let options: Options = {}
/** Whether what was compiled last is an OpenAPI document, in which objects are closed unless it or the option says otherwise */
let isOpenAPI = false
/** The example that is shown, until it is edited */
let example: {id: string; schema: string} | undefined
/** The sites that `$ref`s may download from. Not in the link, so that a link can't allow any */
let hosts: string[] = []
/** Whether what comes next is another schema, rather than an edit */
let isNew = true
/** What is wrong with the schema */
let problem: Problem | undefined
/** What to say about the link, until the first edit */
let notice: string | undefined
/** The hash that the page wrote itself */
let ownHash: string | undefined

const input = createInput($('input'), update)
const output = createOutput($('output'))
const compile = createCompiler(show)

function update() {
  notice = undefined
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
  problem = 'problem' in response ? response.problem : undefined
  input.mark(problem)
  $('problem').hidden = !problem && !notice
  $('message').textContent = [notice, problem?.message].filter(Boolean).join('\n')
  const host = problem?.host
  $('allow').hidden = !host
  if ('isOpenAPI' in response) {
    isOpenAPI = response.isOpenAPI
    showOptions('additionalProperties')
  }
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
    link.href = `https://www.typescriptlang.org/play#src=${encodeURIComponent(typescript.toWellFormed())}`
  }
}

$('report').addEventListener('click', event => {
  const fields = {
    playground: toShare(),
    schema: input.text(),
    invocation: toCommand(options, isYAML(input.text())),
    actual: problem?.message ?? output.text(),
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
  let hash = location.pathname // (without one: better no link than an old one)
  try {
    hash = await toHash({...(example ? {example: example.id} : {schema: text}), options})
  } catch (error) {
    if (!(error instanceof TooLarge)) {
      throw error
    }
  }
  if (text === input.text()) {
    history.replaceState(null, '', hash)
    ownHash = location.hash
  }
}

/** The link to give to others */
function toShare(): string {
  return location.hostname === REDIRECTED ? ADDRESS + location.hash : location.href
}

async function load() {
  if (location.hash === ownHash) {
    return
  }
  let state: State | undefined
  let warning: string | undefined
  try {
    state = await fromHash(location.hash)
  } catch (error) {
    const reason =
      error instanceof TooLarge ? 'The schema in this link is too large' : 'This link is damaged or cut off'
    warning = `${reason}, so here is an example instead.`
  }
  await open(state ?? {example: EXAMPLES[0]!.id, options: {}}, {warning})
}

let opened = 0

/** @param isEdit whether undoing brings back what was there */
async function open(state: State, {warning, isEdit}: {warning?: string; isEdit?: boolean} = {}) {
  const id = ++opened
  const before = input.text()
  options = state.options
  showOptions()
  let {schema} = state
  let known: (typeof EXAMPLES)[number] | undefined
  if (schema === undefined) {
    known = EXAMPLES.find(_ => _.id === state.example) ?? EXAMPLES[0]!
    try {
      const response = await fetch(`examples/${known.id}.json?v=${COMMIT}`)
      if (!response.ok) {
        throw new Error(`HTTP status ${response.status}`)
      }
      schema = await response.text()
    } catch {
      warning = `The example “${known.label}” couldn’t be downloaded.`
    }
    if (id !== opened || input.text() !== before) {
      return // (there is something newer)
    }
  }
  if (schema === undefined) {
    update()
    if (!before) {
      clearTimeout(saveTimer) // (better the link that failed than one to nothing: it may work the next time)
      ownHash = undefined
    }
    notice = warning
    return
  }
  hosts = []
  isNew = true
  example = known && {id: known.id, schema}
  input.setText(schema, isEdit)
  if (schema === before) {
    update() // (nothing changed for the editor to tell)
  }
  notice = warning
}

// The menu of a phone

const menu = $('menu')
const isPhone = matchMedia(
  '(max-width: 760px), (pointer: coarse) and (max-device-width: 500px), (pointer: coarse) and (max-device-height: 500px)',
)
const movable = [$('share'), $('options-button'), $('format'), document.querySelector('footer')!].map(element => {
  const place = document.createComment('')
  element.before(place)
  return {element, place}
})
function fillMenu() {
  closeMenu()
  for (const {element, place} of movable) {
    if (isPhone.matches) {
      menu.append(element)
    } else {
      place.after(element)
    }
  }
}
function closeMenu() {
  if (menu.matches(':popover-open')) {
    menu.hidePopover()
  }
}
if ('popover' in HTMLElement.prototype) {
  isPhone.addEventListener('change', fillMenu)
  fillMenu()
} else {
  // (Safari before 17: everything stays where it is)
  menu.hidden = $('menu-button').hidden = true
}
menu.addEventListener('beforetoggle', event => {
  const {activeElement} = document
  if (event.newState === 'open' && $('input').contains(activeElement)) {
    ;(activeElement as HTMLElement).blur() // (the keyboard would cover the menu)
  }
})
menu.addEventListener('click', event => {
  const clicked = (event.target as Element).closest('button, a')
  // ("Copy link" has something to say first)
  if (clicked && clicked !== $('share')) {
    closeMenu()
  }
})

$('options').addEventListener('toggle', event => {
  if ((event as ToggleEvent).newState === 'open' && isPhone.matches) {
    $('done').focus() // (what opened it is gone, with the menu)
  }
})

// The controls

picker.append(
  new globalThis.Option('Your own schema', ''),
  ...EXAMPLES.map(({id, label}) => new globalThis.Option(`Example: ${label}`, id)),
)
picker.addEventListener('change', () => {
  if (picker.value) {
    open({example: picker.value, options}, {isEdit: true})
  } else if (example) {
    open({schema: '', options}, {isEdit: true})
  } else {
    opened++ // (keeps what is there, also if an example is on its way)
  }
})

$('format').addEventListener('click', () => {
  try {
    JSON.parse(input.text())
  } catch {
    return // (the page says already what is wrong with it)
  }
  input.setText(formatJSON(input.text()), true)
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
    const isDefault = value === option.default && option.key !== 'additionalProperties'
    options = value === undefined || isDefault ? others : {...others, [option.key]: value}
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

function showOptions(only?: string) {
  for (const {option, control} of controls.filter(_ => only === undefined || _.option.key === only)) {
    const standard = option.key === 'additionalProperties' ? !isOpenAPI : option.default
    control.set(options[option.key] ?? standard)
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
      const copied = Promise.resolve(text())
      // Safari only allows this right in the click, so the text has to come later
      const blob = copied.then(_ => new Blob([_], {type: 'text/plain'}))
      blob.catch(() => {}) // (`copied` says so already)
      const item = new ClipboardItem({'text/plain': blob})
      await Promise.all([copied, navigator.clipboard.write([item])])
      button.textContent = 'Copied'
    } catch (error) {
      button.textContent = error instanceof TooLarge ? 'Too large' : 'Not allowed'
    }
    setTimeout(() => {
      button.textContent = label
      if (menu.contains(button)) {
        closeMenu()
      }
    }, 1500)
  })
}
copyOnClick('copy', () => output.text())
copyOnClick('copy-command', () => $('command').textContent!)
copyOnClick('share', async () => {
  await save()
  if (!location.hash) {
    throw new TooLarge()
  }
  return toShare()
})

// The keyboard of a phone covers the page without making it smaller, so that the types would be under it

const screen = window.visualViewport
const isTouch = matchMedia('(pointer: coarse)')
function fit() {
  if (!screen) {
    return
  }
  const height = `${Math.round(screen.height * screen.scale)}px`
  const {body, activeElement} = document
  // (iOS also scrolls the page, even though it all fits. Who has zoomed in scrolls it themselves)
  body.style.translate = screen.scale === 1 ? `0 ${screen.offsetTop}px` : ''
  body.classList.toggle('typing', isTouch.matches && parseInt(height) < 520 && $('input').contains(activeElement))
  if (body.style.height !== height) {
    body.style.height = height
    input.showCursor()
  }
}
screen?.addEventListener('resize', fit)
screen?.addEventListener('scroll', fit)
fit()

$('version').textContent = VERSION
if (location.protocol === 'http:' && location.hostname === REDIRECTED) {
  location.protocol = 'https:' // (browsers allow no copying over http)
} else {
  addEventListener('hashchange', load)
  load()
}
