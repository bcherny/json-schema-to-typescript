import {defaultKeymap, history, historyKeymap, indentWithTab} from '@codemirror/commands'
import {javascript} from '@codemirror/lang-javascript'
import {json} from '@codemirror/lang-json'
import {yaml} from '@codemirror/lang-yaml'
import {
  bracketMatching,
  ensureSyntaxTree,
  foldGutter,
  foldKeymap,
  HighlightStyle,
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
import {tags} from '@lezer/highlight'
import {isYAML} from './language'
import type {Problem} from './protocol'

const colors = HighlightStyle.define([
  {tag: [tags.propertyName, tags.typeName, tags.definition(tags.typeName)], color: 'var(--key)'},
  {tag: [tags.string, tags.special(tags.string)], color: 'var(--string)'},
  {tag: [tags.keyword, tags.number, tags.bool, tags.null, tags.modifier], color: 'var(--value)'},
  {tag: tags.comment, color: 'var(--quiet)'},
])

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

const common: Extension = [
  indented,
  lineNumbers(),
  foldGutter(),
  drawSelection(),
  bracketMatching(),
  highlightSelectionMatches(),
  search({top: true}),
  syntaxHighlighting(colors),
]

export interface Input {
  text(): string
  /** @param isEdit whether undoing brings back what was there */
  setText(text: string, isEdit?: boolean): void
  /** Scrolls to it, if this has the focus */
  showCursor(): void
  /** Marks where a problem is, if that is known, or nothing */
  mark(problem?: Problem): void
}

export function createInput(parent: HTMLElement, onChange: () => void): Input {
  const language = new Compartment()
  let yamlNow = false
  const languageOf = () => (yamlNow ? yaml() : json())
  const extensions = [
    common,
    longLine,
    history(),
    indentOnInput(),
    lintGutter(),
    placeholder('Paste a JSON Schema here, or pick an example'),
    language.of(json()),
    keymap.of([...defaultKeymap, ...historyKeymap, ...foldKeymap, ...searchKeymap, indentWithTab]),
    EditorView.contentAttributes.of({'aria-label': 'JSON Schema', spellcheck: 'false'}),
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
  const view = new EditorView({parent, extensions})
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
function placeOf(state: EditorState, {offset, key, $ref}: Problem): {from: number; to: number} | undefined {
  const at = (from: number) => {
    const start = Math.min(from, state.doc.length)
    const line = state.doc.lineAt(start)
    return start < line.to ? {from: start, to: start + 1} : {from: Math.max(line.from, line.to - 1), to: line.to}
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
}

export function createOutput(parent: HTMLElement): Output {
  const view = new EditorView({
    parent,
    extensions: [
      common,
      changedLines,
      javascript({typescript: true}),
      keymap.of([...defaultKeymap, ...foldKeymap, ...searchKeymap]),
      EditorState.readOnly.of(true),
      // (else a tap brings up the keyboard, for text that can't be changed)
      EditorView.editable.of(!matchMedia('(pointer: coarse)').matches),
      EditorView.contentAttributes.of({'aria-label': 'TypeScript', tabindex: '0'}),
    ],
  })
  let timer: ReturnType<typeof setTimeout> | undefined
  return {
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
          ...(isShown ? [EditorView.scrollIntoView(from, {yMargin: 60})] : []),
        ],
      })
      if (!showChange) {
        view.scrollDOM.scrollTop = 0
      }
      clearTimeout(timer)
      timer = setTimeout(() => view.dispatch({effects: setChanged.of(undefined)}), 1200)
    },
  }
}
