import {createCompiler} from './compiler'
import {createInput, createOutput, type Input, type Output} from './editors'
import {toHash} from './link'
import type {ExampleRequest, Response} from './protocol'

/*
 * Brings the examples in the pages to life. (pages/live.ts makes them, with the output they have before any edit)
 */

interface Config extends Pick<ExampleRequest, 'outputs' | 'mode' | 'options'> {
  toggle?: {key: string; value: unknown}
  /** The line of the output to start at */
  show?: string
}

const near = new IntersectionObserver(
  entries => {
    for (const {isIntersecting, target} of entries) {
      if (isIntersecting) {
        near.unobserve(target)
        start(target as HTMLElement)
      }
    }
  },
  {rootMargin: '600px'},
)

/** Each example gets its editors once it is about to be seen */
export function watchExamples(parent: ParentNode): void {
  parent.querySelectorAll('.live').forEach(_ => near.observe(_))
}

function start(live: HTMLElement): void {
  const config: Config = JSON.parse(live.dataset['example']!)
  const find = <T extends HTMLElement = HTMLElement>(selector: string) => live.querySelector<T>(selector)
  const problem = find('.problem')!
  const result = find('.result')
  const types = find('.types')!
  const reset = find<HTMLButtonElement>('.reset')!
  const toggle = find<HTMLInputElement>('.option input')
  const link = find<HTMLAnchorElement>('.open')
  let compile: ReturnType<typeof createCompiler> | undefined

  const inputs = new Map<string, {input: Input; original: string}>()
  let dataFile: string | undefined
  for (const pane of live.querySelectorAll<HTMLElement>('.input')) {
    const pre = pane.querySelector('pre')!
    const original = pre.textContent!
    const file = pane.dataset['file']!
    if (pane.classList.contains('data')) {
      dataFile = file
    }
    const input = createInput(pane, update, {isExample: true, label: file, text: original})
    pre.remove()
    inputs.set(file, {input, original})
  }
  const outputs = new Map<string, Output>()
  for (const pane of live.querySelectorAll<HTMLElement>('.output')) {
    const pre = pane.querySelector('pre')!
    const output = createOutput(pane, {isExample: true, text: pre.textContent!})
    outputs.set(pane.dataset['file']!, output)
    pre.remove()
    if (config.show) {
      output.scrollTo(config.show)
    }
  }
  // (the first edit then doesn't have to wait for the library)
  live.addEventListener('pointerenter', prepare, {once: true})
  live.addEventListener('focusin', prepare, {once: true})

  function prepare() {
    compile ??= createCompiler(show)
  }

  function options(): Record<string, unknown> {
    const {options, toggle: option} = config
    return option && toggle!.checked ? {...options, [option.key]: option.value} : options
  }

  function update() {
    prepare()
    const all = [...inputs].map(([file, {input}]) => [file, input.text()] as const)
    const files = Object.fromEntries(all.filter(([file]) => file !== dataFile))
    const data = dataFile === undefined ? undefined : inputs.get(dataFile)!.input.text()
    compile!({files, outputs: config.outputs, mode: config.mode, options: options(), data})
    reset.hidden = [...inputs.values()].every(({input, original}) => input.text() === original)
    showEdits()
  }

  function show(response: Response) {
    const wrong = 'problem' in response ? response.problem : undefined
    for (const [file, {input}] of inputs) {
      input.mark(wrong?.file === file ? wrong : undefined)
    }
    problem.hidden = !wrong
    problem.textContent = wrong ? withoutPlace(wrong.message) : ''
    types.classList.toggle('stale', Boolean(wrong))
    if ('outputs' in response) {
      for (const [file, output] of outputs) {
        output.setText(response.outputs[file]!.trimEnd(), true)
      }
      const {check} = response
      if (result && check) {
        find('.call')!.textContent = `${check.type}.parse(data)`
        const text = check.error ?? `Valid. From here on, TypeScript knows that data is of the type ${check.type}.`
        result.querySelector('pre')!.textContent = text
        result.classList.toggle('valid', !check.error)
      }
    }
    linkToPlayground()
  }

  async function linkToPlayground() {
    if (link) {
      const [first] = inputs.values()
      const {style, ...others} = options() as {style?: Record<string, never>}
      const flat = Object.fromEntries(Object.entries(style ?? {}).map(([key, _]) => [`style.${key}`, _]))
      const hash = await toHash({schema: first!.input.text(), options: {...others, ...flat}})
      link.href = link.href.replace(/#.*/s, '') + hash
    }
  }

  reset.addEventListener('click', () => {
    for (const {input, original} of inputs.values()) {
      if (input.text() !== original) {
        input.setText(original, true)
      }
    }
  })
  toggle?.addEventListener('change', update)

  // The edits to try: each is on if its text is there
  const edits = [...live.querySelectorAll<HTMLInputElement>('.edits input')]
  function showEdits() {
    for (const box of edits) {
      const {from, to} = box.dataset as {from: string; to: string}
      const texts = [...inputs.values()].map(_ => _.input.text())
      const isOn = texts.some(_ => _.includes(to))
      box.checked = isOn
      box.disabled = !isOn && !texts.some(_ => _.includes(from))
    }
  }
  for (const box of edits) {
    const apply = () => {
      const {from, to} = box.dataset as {from: string; to: string}
      const [before, after] = box.checked ? [from, to] : [to, from]
      for (const {input} of inputs.values()) {
        if (input.replace(before, after)) {
          return
        }
      }
    }
    box.addEventListener('change', apply)
    // (before this script ran, somebody may have clicked on it)
    if (box.checked) {
      apply()
    }
  }
  if (toggle && toggle.checked !== toggle.defaultChecked) {
    update()
  }
}

/** The command line also shows the lines around a mistake, which are right beside it here */
function withoutPlace(message: string): string {
  return message.replace(/\n\n +\S+:\d+:\d+\n( +\d* \|.*(\n|$))+/g, '\n').trim()
}
