import {watchExamples} from './live'
import {createSearch} from './search'

watchExamples(document)
createSearch()

// "Try it" in a table opens an example under its row

for (const button of document.querySelectorAll<HTMLButtonElement>('.try')) {
  const row = button.closest('tr')!
  const template = row.nextElementSibling as HTMLTemplateElement
  let example: Element | undefined
  button.addEventListener('click', () => {
    if (!example) {
      template.after(template.content.cloneNode(true))
      example = template.nextElementSibling!
      watchExamples(example)
    } else {
      example.toggleAttribute('hidden')
    }
    const isOpen = !example.hasAttribute('hidden')
    button.ariaExpanded = String(isOpen)
    button.textContent = isOpen ? 'Close' : 'Try it'
  })
}

// Copying

for (const code of document.querySelectorAll('.code')) {
  const button = document.createElement('button')
  button.type = 'button'
  button.className = 'copy'
  button.textContent = 'Copy'
  button.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(code.querySelector('pre')!.textContent!)
      button.textContent = 'Copied'
    } catch {
      button.textContent = 'Couldn’t copy'
    }
    setTimeout(() => (button.textContent = 'Copy'), 1500)
  })
  code.append(button)
}

// The menu is a list beside the page, or on a small screen one to open

const menu = document.querySelector<HTMLDetailsElement>('.menu')
if (menu) {
  const isSmall = matchMedia('(max-width: 900px)')
  const fit = () => (menu.open = !isSmall.matches)
  isSmall.addEventListener('change', fit)
  fit()
  menu.addEventListener('click', event => {
    if (isSmall.matches && (event.target as Element).closest('a')) {
      menu.open = false
    }
  })
}
