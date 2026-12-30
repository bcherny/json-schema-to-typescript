import {defaultKeymap, history, historyKeymap, indentWithTab} from '@codemirror/commands'
import {javascript} from '@codemirror/lang-javascript'
import {json} from '@codemirror/lang-json'
import {yaml} from '@codemirror/lang-yaml'
import {
  bracketMatching,
  ensureSyntaxTree,
  foldGutter,
  foldKeymap,
  indentOnInput,
  syntaxHighlighting,
} from '@codemirror/language'
import {lintGutter, setDiagnostics} from '@codemirror/lint'
import {highlightSelectionMatches, search, searchKeymap} from '@codemirror/search'
import {Compartment, EditorState, Extension, RangeSetBuilder, StateEffect, StateField} from '@codemirror/state'
import {
  Decoration,
  DecorationSet,
  drawSelection,
  EditorView,
  keymap,
  lineNumbers,
  placeholder,
  ViewPlugin,
} from '@codemirror/view'
import {colors} from './colors'
import {isYAML} from './language'
import type {Problem} from './protocol'

/** Tells style.css how far each line in sight is indented, for where long lines wrap */
const indented = ViewPlugin.define(
  view => {
    const find = () => {
      const lines = new RangeSetBuilder<Decoration>()
      for (const {from, to} of view.visibleRanges) {
        for (let at = from; at <= to;) {
          const line = view.state.doc.lineAt(at)
          // (deeper, there would be no room left for the text)
          const indent = Math.min(/^ */.exec(line.text)![0].length, 16)
          lines.add(line.from, line.from, Decoration.line({attributes: {style: `--indent: ${indent}`}}))
          at = line.to + 1
        }
      }
      return lines.finish()
    }
    const plugin = {
      lines: find(),
      update({docChanged, viewportChanged}: {docChanged: boolean; viewportChanged: boolean}) {
        if (docChanged || viewportChanged) {
          plugin.lines = find()
        }
      },
    }
    return plugin
  },
  {decorations: ({lines}) => lines},
)

/** CodeMirror leaves out parts of lines from this length on, and finds the wrong ones if style.css scales the editor */
const LONG_LINE = 20_000
const longLine = EditorView.editorAttributes.compute(['doc'], ({doc}) => {
  for (const line of doc.length < LONG_LINE ? [] : doc.iterLines()) {
    if (line.length >= LONG_LINE) {
      return {class: 'long-line'}
    }
  }
  return {class: ''}
})

const common: Extension = [indented, drawSelection(), bracketMatching(), syntaxHighlighting(colors)]

/** For the playground. On a page with more than an editor, the browser's own search has to work */
const large: Extension = [
  lineNumbers(),
  foldGutter(),
  highlightSelectionMatches(),
  search({top: true}),
  keymap.of([...foldKeymap, ...searchKeymap]),
]

interface Settings {
  /** Whether it is one of the examples on a page of the docs, instead of the playground */
  isExample?: boolean
  /** For screen readers */
  label?: string
  /** What is there at first */
  text?: string
}

export interface Input {
  text(): string
  /** @param isEdit whether undoing brings back what was there */
  setText(text: string, isEdit?: boolean): void
  /** Replaces the first `from`, and shows it. False if it isn't there */
  replace(from: string, to: string): boolean
  /** Scrolls to it, if this has the focus */
  showCursor(): void
  /** Marks where a problem is, if that is known, or nothing */
  mark(problem?: Problem): void
}

export function createInput(
  parent: HTMLElement,
  onChange: () => void,
  {isExample = false, label = 'JSON Schema', text: first = ''}: Settings = {},
): Input {
  const language = new Compartment()
  let yamlNow = isYAML(first)
  const languageOf = () => (yamlNow ? yaml() : json())
  const extensions = [
    common,
    longLine,
    history(),
    indentOnInput(),
    // (on a page, Tab has to lead out of the editor)
    isExample ? [] : [large, lintGutter(), keymap.of([indentWithTab])],
    placeholder(isExample ? 'Empty' : 'Paste a JSON Schema here, or pick an example'),
    language.of(languageOf()),
    keymap.of([...defaultKeymap, ...historyKeymap]),
    EditorView.contentAttributes.of({'aria-label': label, spellcheck: 'false'}),
    EditorView.updateListener.of(({docChanged}) => {
      if (!docChanged) {
        return
      }
      // (enough to tell: a schema can be megabytes long)
      const isNowYAML = isYAML(view.state.sliceDoc(0, 1000))
      if (isNowYAML !== yamlNow) {
        yamlNow = isNowYAML
        queueMicrotask(() => view.dispatch({effects: language.reconfigure(languageOf())}))
      }
      onChange()
    }),
  ]
  const view = new EditorView({parent, extensions, doc: first})
  return {
    text: () => view.state.doc.toString(),
    setText(text, isEdit = false) {
      if (isEdit) {
        const changes = {from: 0, to: view.state.doc.length, insert: text}
        view.dispatch({changes, selection: {anchor: 0}, scrollIntoView: true})
        return
      }
      view.setState(EditorState.create({doc: text, extensions}))
      yamlNow = isYAML(text)
      view.dispatch({effects: language.reconfigure(languageOf())})
      onChange()
    },
    replace(from, to) {
      const at = view.state.sliceDoc().indexOf(from)
      if (at >= 0) {
        view.dispatch({changes: {from: at, to: at + from.length, insert: to}})
      }
      return at >= 0
    },
    showCursor() {
      if (view.hasFocus) {
        view.dispatch({effects: EditorView.scrollIntoView(view.state.selection.main.head)})
      }
    },
    mark(problem) {
      const place = problem && placeOf(view.state, problem)
      const diagnostics = place ? [{...place, severity: 'error' as const, message: problem.message}] : []
      view.dispatch(setDiagnostics(view.state, diagnostics))
    },
  }
}

/** Where to point: at the syntax error, or at the key or `$ref` that is named, if there is only one */
function placeOf(state: EditorState, {offset, length = 1, key, $ref}: Problem): {from: number; to: number} | undefined {
  const at = (from: number) => {
    const start = Math.min(from, state.doc.length)
    const line = state.doc.lineAt(start)
    return start < line.to
      ? {from: start, to: Math.min(start + length, line.to)}
      : {from: Math.max(line.from, line.to - 1), to: line.to}
  }
  if (offset !== undefined && offset >= 0) {
    return at(offset)
  }
  const tree = ensureSyntaxTree(state, state.doc.length, 200)
  if (!tree) {
    return undefined
  }
  const places: {from: number; to: number}[] = []
  tree.iterate({
    enter(node) {
      if (offset !== undefined) {
        if (node.type.isError && !places.length) {
          places.push(at(node.from))
        }
        return
      }
      const isKey = node.name === 'PropertyName' || node.name === 'Key'
      if (!isKey || node.to - node.from > 1000) {
        return
      }
      const name = unquote(state.sliceDoc(node.from, node.to))
      if (key !== undefined && name === key) {
        places.push({from: node.from, to: node.to})
      } else if (key === undefined && $ref !== undefined && name === '$ref') {
        const value = node.node.parent?.lastChild
        const target = value && unquote(state.sliceDoc(value.from, value.to))
        if (value && (target === $ref || target?.split('#')[0] === $ref)) {
          places.push({from: value.from, to: value.to})
        }
      }
    },
  })
  // (a `$ref` that leads nowhere may be there several times: the first is as wrong as the others)
  return places.length === 1 || $ref !== undefined ? places[0] : undefined
}

function unquote(text: string): string {
  try {
    return text.startsWith('"') ? JSON.parse(text) : text.replace(/^'(.*)'$/, '$1')
  } catch {
    return text
  }
}

const setChanged = StateEffect.define<{from: number; to: number} | undefined>()

/** The lines that the last edit of the schema changed */
const changedLines = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(lines, {effects, state}) {
    for (const effect of effects) {
      if (effect.is(setChanged)) {
        const ranges = []
        if (effect.value) {
          for (let {from} = state.doc.lineAt(effect.value.from); from <= effect.value.to;) {
            ranges.push(Decoration.line({class: 'changed'}).range(from))
            from = state.doc.lineAt(from).to + 1
          }
        }
        return Decoration.set(ranges)
      }
    }
    return lines
  },
  provide: field => EditorView.decorations.from(field),
})

/** More than this isn't an edit to follow, but another schema */
const MOST_CHANGED = 4000

export interface Output {
  text(): string
  setText(text: string, showChange: boolean): void
  /** Scrolls its first line that has this to the top, but not the page */
  scrollTo(text: string): void
}

export function createOutput(parent: HTMLElement, {isExample = false, text: first = ''}: Settings = {}): Output {
  const view = new EditorView({
    parent,
    doc: first,
    extensions: [
      common,
      isExample ? [] : large,
      changedLines,
      javascript({typescript: true}),
      keymap.of(defaultKeymap),
      EditorState.readOnly.of(true),
      // (else a tap brings up the keyboard, for text that can't be changed)
      EditorView.editable.of(!matchMedia('(pointer: coarse)').matches),
      EditorView.contentAttributes.of({'aria-label': 'TypeScript', tabindex: '0'}),
    ],
  })
  let timer: ReturnType<typeof setTimeout> | undefined
  const scrollTo = (position: number, margin: number) =>
    view.requestMeasure({
      read: () => view.lineBlockAt(position),
      write({top, bottom}) {
        const {scrollTop, clientHeight} = view.scrollDOM
        if (top < scrollTop || bottom > scrollTop + clientHeight || !margin) {
          view.scrollDOM.scrollTop = view.documentPadding.top + top - margin
        }
      },
    })
  return {
    scrollTo: text => scrollTo(Math.max(0, view.state.sliceDoc().indexOf(text)), 0),
    text: () => view.state.doc.toString(),
    setText(text, showChange) {
      const old = view.state.doc.toString()
      if (old === text) {
        return
      }
      // Only what differs is replaced, so that the rest stays where it is
      let from = 0
      const shortest = Math.min(old.length, text.length)
      while (from < shortest && old[from] === text[from]) {
        from++
      }
      let same = 0
      while (same < shortest - from && old[old.length - 1 - same] === text[text.length - 1 - same]) {
        same++
      }
      const to = text.length - same
      const isShown = showChange && to - from < MOST_CHANGED
      view.dispatch({
        changes: {from, to: old.length - same, insert: text.slice(from, to)},
        effects: [
          setChanged.of(isShown ? {from, to} : undefined),
          // (that would scroll the page as well)
          ...(isShown && !isExample ? [EditorView.scrollIntoView(from, {yMargin: 60})] : []),
        ],
      })
      if (!showChange) {
        view.scrollDOM.scrollTop = 0
      }
      if (isExample && isShown) {
        scrollTo(from, 60)
      }
      clearTimeout(timer)
      timer = setTimeout(() => view.dispatch({effects: setChanged.of(undefined)}), 1200)
    },
  }
}
