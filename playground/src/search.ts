import type {Section} from '../pages/docs'

const MOST = 12

/** The sections that have each word of `query`, the likeliest first */
export function find(sections: Section[], query: string): Section[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean)
  const scoreOf = ({title, text, page}: Section) => {
    const [inTitle, inText] = [title.toLowerCase(), `${page} ${text}`.toLowerCase()]
    let score = 0
    for (const word of words) {
      if (inTitle.includes(word)) {
        score += inTitle === word ? 30 : inTitle.startsWith(word) ? 12 : 8
      } else if (inText.includes(word)) {
        score += 1
      } else {
        return 0
      }
    }
    return score
  }
  return words.length
    ? sections
        .map(section => ({section, score: scoreOf(section)}))
        .filter(_ => _.score)
        .sort((a, b) => b.score - a.score)
        .slice(0, MOST)
        .map(_ => _.section)
    : []
}

export function createSearch(): void {
  const dialog = document.querySelector<HTMLDialogElement>('#search')!
  const input = dialog.querySelector('input')!
  const list = dialog.querySelector('ol')!
  const note = dialog.querySelector('p')!
  const root = new URL('.', import.meta.url)
  let sections: Promise<Section[]> | undefined

  function open() {
    sections ??= fetch(new URL('search.json', root), {cache: 'no-cache'}).then(_ => _.json())
    sections.catch(() => (sections = undefined))
    dialog.showModal()
    input.select()
  }

  async function show() {
    const {value} = input
    let found: Section[] = []
    let message = ''
    try {
      found = find(await sections!, value)
      message = value.trim() && !found.length ? `Nothing in the docs has “${value.trim()}”.` : ''
    } catch {
      message = 'The search didn’t load. Try again in a moment.'
    }
    if (value !== input.value) {
      return
    }
    note.textContent = message
    note.hidden = !message
    list.replaceChildren(
      ...found.map(({title, page, text, url}) => {
        const link = document.createElement('a')
        link.href = new URL(url, root).href
        for (const [tag, content] of [
          ['strong', title],
          ['span', page === title ? '' : page],
          ['small', excerpt(text, value)],
        ] as const) {
          const element = document.createElement(tag)
          element.textContent = content
          link.append(element)
        }
        const item = document.createElement('li')
        item.append(link)
        return item
      }),
    )
  }

  document.querySelector('#search-button')!.addEventListener('click', open)
  document.addEventListener('keydown', event => {
    const isTyping = (event.target as Element).closest?.(
      'input:not([type=checkbox]), select, textarea, [contenteditable]',
    )
    if (event.key === '/' && !isTyping && !event.ctrlKey && !event.metaKey && !event.altKey) {
      event.preventDefault()
      open()
    }
  })
  input.addEventListener('input', show)
  dialog.addEventListener('keydown', event => {
    const links = [...list.querySelectorAll('a')]
    const at = links.indexOf(document.activeElement as HTMLAnchorElement)
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      const next = at + (event.key === 'ArrowDown' ? 1 : -1)
      ;(next < 0 ? input : links[Math.min(next, links.length - 1)])?.focus()
    } else if (event.key === 'Enter' && at < 0) {
      links[0]?.click()
    }
  })
  dialog.addEventListener('click', event => {
    // (its backdrop counts as itself)
    if (event.target === dialog || (event.target as Element).closest('a')) {
      dialog.close()
    }
  })
}

/** What is around the first word that is found */
function excerpt(text: string, query: string): string {
  const word = query.toLowerCase().trim().split(/\s+/)[0]!
  const at = text.toLowerCase().indexOf(word)
  const start = at < 60 ? 0 : text.indexOf(' ', at - 40) + 1
  return (start ? '… ' : '') + text.slice(start, start + 140) + (text.length > start + 140 ? ' …' : '')
}
