import {createHash} from 'crypto'
import {existsSync, FSWatcher, readFileSync, realpathSync, rmSync, statSync, watch, writeFileSync} from 'fs'
import {basename, dirname, join, relative, resolve, sep} from 'path'
import {glob} from 'tinyglobby'
import {fileURLToPath} from 'url'
import type {Options} from './index'

/*
 * `json2ts --watch`: does what the command does without it, again and again. Each run lists and checks all schemas, so
 * that it can't miss one, but only compiles those that changed, or that read a file that did.
 *
 * A file or directory is always watched before it is read: a change is either in what was read, or starts another run.
 */

/** Editors and `git` change files in a few steps. A run waits until there has been no change for this long */
const QUIET_MS = 20
/** ... but no longer than this, if something keeps on writing */
const MAX_WAIT_MS = 200
/** An error is only told if nothing changes for this long, as a file may have been half written */
const ERROR_WAIT_MS = 50

/** The schemas that are compiled together (one, without `--imports`), and the paths for their types */
type Files = readonly (readonly [schema: string, output: string])[]

/** What compiling `files` gave: `result`, or else `error` */
interface Compiled {
  files: Files
  result?: unknown
  error?: unknown
  /** What was in the files that it read, or tried to: `fingerprint`, by absolute path */
  read: Map<string, string>
  isErrorTold: boolean
}

/** The names in a directory that matter, or all of them */
type Names = Set<string> | 'all'

export class Watcher {
  /** By `Files`. Each run drops those that it had no use for */
  private compiled = new Map<string, Compiled>()
  /** The types that are there because of this process, by real path */
  private outputs = new Map<string, string>()

  private readonly watchers = new Map<string, FSWatcher>()
  private wanted = new Map<string, Names>()
  /** What the run before wanted, until this one is done */
  private wantedBefore = new Map<string, Names>()
  /** Why watching isn't possible, such as a limit of the system */
  private fatal: Error | undefined

  /** When the first and the last change came that no run has seen */
  private firstChange: number | undefined
  private lastChange = 0
  private wake: (() => void) | undefined

  // Of the current run
  private fingerprints = new Map<string, string>()
  private used = new Map<string, Compiled>()
  private current = new Set<string>()

  // Of all runs since a line was last printed
  private isAnyDifferent = false
  private readonly updated = new Set<string>()
  private readonly removed = new Set<string>()
  private failure: string | undefined

  constructor(private readonly printError: (error: unknown) => void) {}

  /**
   * Calls `run` now and after each change, until it is killed. `run` tells this what it uses, with the methods below.
   * If the first run throws, so does this: then the command is wrong, rather than a schema.
   */
  async start(run: () => Promise<void>): Promise<never> {
    let since = performance.now()
    let isFirst = true
    for (;;) {
      this.firstChange = undefined
      this.fingerprints = new Map()
      this.used = new Map()
      this.current = new Set()
      this.wantedBefore = this.wanted
      this.wanted = new Map()
      let thrown: {error: unknown} | undefined
      try {
        await run()
        // (one that is gone is news too, even if its types stay)
        this.isAnyDifferent ||= [...this.compiled.keys()].some(_ => !this.used.has(_))
        this.compiled = this.used
        this.removeOldOutputs()
      } catch (error) {
        if (isFirst) {
          throw error
        }
        thrown = {error}
        // It may not have got to everything
        this.used.forEach((_, key) => this.compiled.set(key, _))
        this.wantedBefore.forEach((names, directory) => this.want(directory, names))
      }
      this.wantedBefore = new Map()
      for (const directory of this.watchers.keys()) {
        if (!this.wanted.has(directory)) {
          this.unwatch(directory)
        }
      }
      const duration = performance.now() - since
      if (thrown || [...this.used.values()].some(_ => _.error !== undefined && !_.isErrorTold)) {
        await sleep(ERROR_WAIT_MS)
      }
      if (this.fatal) {
        throw this.fatal
      }
      if (this.firstChange === undefined || isFirst) {
        this.tell(thrown, duration, isFirst)
        isFirst = false
        await this.nextChange()
        since = this.firstChange!
      }
      await this.quiet()
    }
  }

  /** Watches all that is in a directory, but not in those below it */
  watchDirectory(directory: string): void {
    this.watch(resolve(directory), 'all')
  }

  /** Watches a file or directory itself, also if it isn't there yet */
  watchPath(path: string): void {
    const absolute = resolve(path)
    this.watch(dirname(absolute), new Set([fold(basename(absolute))]))
    const real = realPath(absolute)
    if (real !== undefined && real !== absolute) {
      this.watch(dirname(real), new Set([fold(basename(real))]))
    }
  }

  /** Watches each directory that files matching a glob can be in. `base` is where the glob starts from */
  async watchGlob(pattern: string, base: string): Promise<void> {
    this.watchPath(base)
    this.watchDirectory(base)
    // `a/*/b/*.json` is in `a`, `a/*` and `a/*/b`. If a slash is part of a choice, it could be anywhere
    const segments = pattern.split('/').slice(0, -1)
    const isSimple = !pattern.startsWith('!') && !/[{(][^})]*\//.test(pattern)
    const options = {absolute: true, expandDirectories: false, onlyDirectories: true}
    const list = () =>
      isSimple
        ? glob(segments.map((_, i) => segments.slice(0, i + 1).join('/')).filter(Boolean), options)
        : glob('**', {...options, cwd: base})
    // (again if there is a new one, as something may have been made in it before it was watched)
    for (let count = -1; count !== this.wanted.size;) {
      count = this.wanted.size
      for (const directory of await list()) {
        const path = resolve(directory)
        if (isBelow(resolve(base), path)) {
          this.watchDirectory(path)
        }
      }
    }
  }

  /**
   * What `compile` gives for `files`, or gave the last time if nothing that it read has changed. Undefined if it
   * failed. It has to use the options that it is passed, which tell this what `$ref`s lead to.
   */
  async compile<T>(
    files: Files,
    options: Partial<Options>,
    compile: (options: Partial<Options>) => Promise<T>,
  ): Promise<T | undefined> {
    const key = JSON.stringify(files)
    let compiled = this.compiled.get(key)
    if (!compiled || ![...compiled.read].every(([file, before]) => this.fingerprint(file) === before)) {
      this.isAnyDifferent = true
      const read = new Map<string, string>()
      const onRead = (file: string) => {
        if (!read.has(file)) {
          read.set(file, this.fingerprint(file))
        }
      }
      files.forEach(([schema]) => onRead(resolve(schema)))
      const {$refOptions} = options
      const resolvers = $refOptions?.resolve ?? {}
      compiled = await compile({
        ...options,
        // (`false` switches all of them off)
        $refOptions:
          typeof resolvers === 'object'
            ? {...$refOptions, resolve: {...resolvers, watch: {order: -1, canRead: new ReadListener(onRead), read: ''}}}
            : $refOptions,
      }).then(
        result => ({files, result, read, isErrorTold: false}),
        (error: unknown) => ({files, error: error ?? new Error('Unknown error'), read, isErrorTold: false}),
      )
    }
    this.used.set(key, compiled)
    if (compiled.error !== undefined) {
      // The types stay as they were
      files.forEach(([, output]) => this.current.add(realPath(output) ?? resolve(output)))
    }
    return compiled.result as T | undefined
  }

  /** Writes types, unless they are there already, so that what watches those sees no change */
  write(path: string, types: string): void {
    if (textOf(path) !== types) {
      writeFileSync(path, types)
      this.updated.add(path)
    }
    const real = realPath(path) ?? resolve(path)
    this.outputs.set(real, types)
    this.current.add(real)
  }

  /** Whether the types at `path` were written by this process */
  hasWritten(path: string): boolean {
    const types = this.outputs.get(realPath(path) ?? '')
    return types !== undefined && types === textOf(path)
  }

  /** Those of schemas that are gone. Not if somebody else changed them, though */
  private removeOldOutputs(): void {
    for (const [path, types] of this.outputs) {
      if (!this.current.has(path)) {
        if (textOf(path) === types) {
          rmSync(path, {force: true})
          this.removed.add(relative(process.cwd(), path))
        }
        this.outputs.delete(path)
      }
    }
  }

  private tell(thrown: {error: unknown} | undefined, duration: number, isFirst: boolean): void {
    const failed = [...this.used.values()].filter(_ => _.error !== undefined)
    // (a file that many schemas refer to gives each of them the same error)
    const errors = new Map(failed.filter(_ => !_.isErrorTold).map(_ => [String(_.error), _.error]))
    errors.forEach(_ => this.printError(_))
    failed.forEach(_ => (_.isErrorTold = true))
    const failure = thrown && String(thrown.error)
    const isNews = this.isAnyDifferent || this.updated.size > 0 || this.removed.size > 0 || failure !== this.failure
    if (thrown && isNews) {
      this.printError(thrown.error)
    }
    this.failure = failure
    if (isNews) {
      const schemas = [...this.used.values()].reduce((sum, _) => sum + (_.error === undefined ? _.files.length : 0), 0)
      const changes = [
        this.updated.size && `updated ${nameOrCount(this.updated, 'files')}`,
        this.removed.size && `removed ${nameOrCount(this.removed, 'files')}`,
      ].filter(Boolean)
      const done = isFirst ? `compiled ${count(schemas, 'schema')}` : changes.join(', ') || 'no types changed'
      // (compiled together, none of them get types if one is wrong)
      const because =
        failed.length &&
        (failed[0].files.length > 1
          ? 'because of the error above'
          : `errors in ${nameOrCount(new Set(failed.map(_ => _.files[0][0])), 'schemas')}`)
      const line = [done, because].filter(Boolean).join(', ')
      console.log(
        `${new Date().toTimeString().slice(0, 8)} ${line[0].toUpperCase()}${line.slice(1)} (${Math.round(duration)} ms)` +
          (isFirst ? '. Watching for changes.' : ''),
      )
    }
    this.isAnyDifferent = false
    this.updated.clear()
    this.removed.clear()
  }

  private async nextChange(): Promise<void> {
    if (this.firstChange === undefined) {
      await new Promise<void>(_ => (this.wake = _))
    }
  }

  private async quiet(): Promise<void> {
    for (;;) {
      const now = performance.now()
      const wait = Math.min(this.lastChange + QUIET_MS, (this.firstChange ?? 0) + MAX_WAIT_MS) - now
      if (wait <= 0) {
        return
      }
      await sleep(wait)
    }
  }

  private onChange(): void {
    this.lastChange = performance.now()
    this.firstChange ??= this.lastChange
    this.wake?.()
  }

  private onEvent(directory: string, type: string, name: string | null): void {
    if (name !== null) {
      const isWanted = [this.wanted, this.wantedBefore].some(_ => {
        const names = _.get(directory)
        return names === 'all' || names?.has(fold(name))
      })
      // (it gets its own name when it is moved or deleted)
      const isItself = name === basename(directory)
      if (isEditorFile(name) || !(isWanted || isItself)) {
        return
      }
      if (type === 'rename') {
        // What was watched may be elsewhere now, with another directory in its place
        const paths = [join(directory, name), ...(isItself ? [directory] : [])]
        for (const watched of this.watchers.keys()) {
          if (paths.some(_ => isBelow(_, watched))) {
            this.unwatch(watched)
          }
        }
      }
    }
    this.onChange()
  }

  private want(directory: string, names: Names): void {
    const others = this.wanted.get(directory)
    this.wanted.set(directory, names === 'all' || others === 'all' ? 'all' : new Set([...names, ...(others ?? [])]))
  }

  /** Watches `directory`, or as long as there is none, the closest one above it for the next step towards it */
  private watch(directory: string, names: Names): void {
    this.want(directory, names)
    while (!this.watchers.has(directory)) {
      try {
        const watcher = watch(directory, (type, name) => this.onEvent(directory, type, name))
        this.watchers.set(directory, watcher)
        watcher.on('error', (error: NodeJS.ErrnoException) => {
          // (Windows says EPERM when the directory is deleted)
          if (existsSync(directory) && error.code !== 'EPERM') {
            this.fatal ??= error
          }
          if (this.watchers.get(directory) === watcher) {
            this.unwatch(directory)
          }
          this.onChange()
        })
      } catch (error) {
        const {code = ''} = error as NodeJS.ErrnoException
        const parent = dirname(directory)
        if (!['ENOENT', 'ENOTDIR'].includes(code) || parent === directory) {
          // One that can't be opened can't have schemas that change either, as far as we can tell
          if (!['EACCES', 'EPERM', 'ELOOP'].includes(code)) {
            this.fatal ??= error as Error
          }
          return
        }
        this.watch(parent, new Set([fold(basename(directory))]))
        if (!existsSync(directory)) {
          return
        }
      }
    }
  }

  private unwatch(directory: string): void {
    this.watchers.get(directory)?.close()
    this.watchers.delete(directory)
  }

  /** Tells whether a file has changed. (By its contents: times are too coarse for two changes in a row) */
  private fingerprint(file: string): string {
    this.watchPath(file)
    let fingerprint = this.fingerprints.get(file)
    if (fingerprint === undefined) {
      try {
        // (a pipe may never end)
        fingerprint = statSync(file).isFile() ? createHash('sha1').update(readFileSync(file)).digest('base64') : 'other'
      } catch {
        fingerprint = 'none'
      }
      this.fingerprints.set(file, fingerprint)
    }
    return fingerprint
  }
}

/**
 * Finds out which files `$ref`s lead to, as the `canRead` of a resolver that then can't read any. (Not a function: the
 * library doesn't reuse work between files if its options have one, since it can't compare those)
 */
class ReadListener extends RegExp {
  constructor(private readonly onRead: (file: string) => void) {
    super('')
  }
  [Symbol.search](url: string): number {
    if (!/^[a-z][a-z\d+.-]+:/i.test(url)) {
      try {
        this.onRead(fileURLToPath(`file://${url.replace(/^(?!\/)/, '/')}`))
      } catch {
        // (no path that a file can have)
      }
    }
    return -1
  }
}

/** The backups, locks and half-written copies that editors put next to a file while it is open or being saved */
export function isEditorFile(path: string): boolean {
  return /~$|^#.*#$|^\.#|^\..*\.sw[a-z]$|^4913$|\.tmp$|\.(json\w*|ya?ml)\.tmp[.-]|___jb_\w+___$/.test(basename(path))
}

/** Systems differ on whether case counts in the name of a file, and on how they write accents */
function fold(name: string): string {
  return name.normalize('NFC').toLowerCase()
}

function isBelow(directory: string, path: string): boolean {
  return path === directory || path.startsWith(directory.endsWith(sep) ? directory : directory + sep)
}

function realPath(path: string): string | undefined {
  try {
    return realpathSync.native(path)
  } catch {
    return undefined
  }
}

function textOf(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf-8')
  } catch {
    return undefined
  }
}

function count(number: number, what: string): string {
  return `${number} ${what}${number === 1 ? '' : 's'}`
}

function nameOrCount(names: ReadonlySet<string>, what: string): string {
  return names.size === 1 ? [...names][0] : `${names.size} ${what}`
}

function sleep(ms: number): Promise<void> {
  return new Promise(_ => setTimeout(_, ms))
}
