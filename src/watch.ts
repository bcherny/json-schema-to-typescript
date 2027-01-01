import {createHash} from 'crypto'
import {
  FSWatcher,
  lstatSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  watch,
  writeFileSync,
} from 'fs'
import {basename, dirname, join, relative, resolve, sep} from 'path'
import {glob} from 'tinyglobby'
import {fileURLToPath} from 'url'
import {isDeepStrictEqual} from 'util'
import {OnlyListens, type Input} from './files'
import type {Options} from './index'
import {toShown} from './pointer'
import {RefError} from './utils'

/*
 * `json2ts --watch`: does what the command does without it, again and again. Each run lists and checks all schemas, so
 * that it can't miss one, but only compiles those that changed, or that read a file that did.
 *
 * A file or directory is always watched before it is read: a change is either in what was read, or starts another run.
 * (Except on macOS: see `RECHECK_MS`.)
 */

/** As many links in a row as Linux follows */
const MAX_LINKS = 40

/** Editors and `git` change files in a few steps. A run waits until there has been no change for this long */
const QUIET_MS = 20
/** ... but no longer than this, if something keeps on writing */
const MAX_WAIT_MS = 200
/** An error is only told if nothing changes for this long, as a file may have been half written */
const ERROR_WAIT_MS = 50
/** ... unless something has kept on changing for this long */
const MAX_SILENCE_MS = 1000

/**
 * Whether the system can watch a directory with all that is below it. (Windows then lets people move the directories in
 * there, which it doesn't if each is watched.) Node can do it on Linux too, but only by watching each file by itself
 */
const CAN_WATCH_TREES = process.platform === 'win32' || process.platform === 'darwin'

/**
 * On macOS, Node has one stream of events for all directories. It starts a new one whenever any of them starts or stops
 * being watched, and what the old one had yet to tell, of the last 10 ms or so, is lost. So everything is read once more
 * this long after that, when the new stream is up
 */
const RECHECK_MS = process.platform === 'darwin' ? 200 : undefined

/** Limits of the system. After any other error there is just nothing to watch, and reading the file says why */
const FATAL_CODES = ['EMFILE', 'ENFILE', 'ENOSPC', 'ENOSYS', 'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM']

/** How long to wait between two downloads of a URL. Longer for one that takes long, to be no burden */
const POLL_MS = 3000
const POLL_FACTOR = 10
const MAX_POLL_MS = 30_000
/** A `$ref` that can't be downloaded is tried again less and less often, but after this many of those at least */
const MAX_RETRY_POLLS = 10
/** A server restarts whenever its code is saved. So it counts only once it has given the same error this many times */
const MAX_FAILURES = 3

/** What is at a URL that is the input for one output: `input`, or else `error` */
interface Page {
  read: () => Promise<Input>
  /** Whether there was an answer yet */
  first: Promise<void>
  input?: Input
  error?: Error
  /** Counts up each time that it changes */
  version: number
  /** How many times in a row there was an error, and how many times the last one */
  failures: number
  sameFailures: number
  failure?: string
  /** How often it was compiled again because of a `$ref`, and how many downloads to wait until the next time */
  retries: number
  untilRetry: number
  timer?: NodeJS.Timeout
}

/** The schemas that are compiled together (one, without `--imports`), and the paths for their types */
type Files = readonly (readonly [schema: string, output: string])[]

/** What compiling `files` gave: `result`, or else `error` */
interface Compiled {
  files: Files
  result?: unknown
  error?: unknown
  /** What was in the files that it read, or tried to: `fingerprint`, by absolute path or URL */
  read: Map<string, string>
  /** Whether it also needed a URL. Then the same files can give something else the next time */
  isOnline: boolean
  isErrorTold: boolean
}

/** The names in a directory that matter, or all of them */
type Names = Set<string> | 'all'

export class Watcher {
  /** By `Files`. Each run drops those that it had no use for */
  private compiled = new Map<string, Compiled>()
  /** The types that are there because of this process, by real path */
  private outputs = new Map<string, string>()

  /** By the real path of a directory */
  private readonly watchers = new Map<string, FSWatcher>()
  /** Which of those are for all that is below them too */
  private readonly trees = new Set<string>()
  private wanted = new Map<string, Names>()
  /** What the run before wanted, until this one is done */
  private wantedBefore = new Map<string, Names>()
  /** Why watching isn't possible, such as a limit of the system */
  private fatal: Error | undefined

  /** By `pageKey`. The system can't watch those, so they are downloaded again and again */
  private readonly pages = new Map<string, Page>()
  private readonly wantedPages = new Set<string>()

  /** When the first and the last change came that no run has seen */
  private firstChange: number | undefined
  private lastChange = 0
  private wake: (() => void) | undefined
  /** When a directory was last started or stopped being watched, if changes from before that may have been lost */
  private restarted: number | undefined
  /** Whether this run only looks for those: nothing is known to have changed */
  private isRecheck = false

  /** The real paths that changed since the last run began, and before that. `undefined` if the system didn't say */
  private changed = new Set<string | undefined>()
  private changedBefore = new Set<string | undefined>()

  /** Directories that the system doesn't let us watch */
  private readonly unwatchable = new Set<string>()
  private readonly warned = new Set<string>()

  /** What was compiled before this was set to another value is compiled again */
  generation = 0

  /** Whether the first run is over. From then on, it's fine if there are no schemas */
  isStarted = false

  // Of the current run
  private fingerprints = new Map<string, string>()
  private realPaths = new Map<string, string | undefined>()
  private used = new Map<string, Compiled>()
  private claimed = new Set<string>()
  private current = new Set<string>()

  /** What `write` left as somebody changed it, by path */
  private left = new Map<string, string>()

  /** Whether anything has changed since all types were last up to date */
  private isBehind = false

  // Of all runs since a line was last printed
  private isAnyDifferent = false
  private readonly updated = new Set<string>()
  private readonly removed = new Set<string>()
  /** What the run before threw */
  private thrownBefore: string | undefined

  /**
   * @param goesOn whether it goes on after an error in the first run, as `run` watches all that can be wrong
   * @param onRun gets all that is wrong after a run, whether or not it was printed before
   */
  constructor(
    private readonly printError: (error: unknown) => void,
    private readonly goesOn = false,
    private readonly onRun: (errors: unknown[]) => void = () => undefined,
  ) {}

  /**
   * Calls `run` now and after each change, until it is killed. `run` tells this what it uses, with the methods below.
   * If the first run throws, so does this, unless it `goesOn`: then the command is wrong, rather than a schema.
   */
  async start(run: () => Promise<void>): Promise<never> {
    let since = performance.now()
    for (;;) {
      this.isRecheck = this.isStarted && this.firstChange === undefined
      this.firstChange = undefined
      if (this.untilRecheck() <= 0) {
        this.restarted = undefined
      }
      this.changedBefore = this.changed
      this.changed = new Set()
      this.fingerprints = new Map()
      this.realPaths = new Map()
      this.used = new Map()
      this.claimed = new Set()
      this.current = new Set()
      this.left = new Map()
      this.wantedBefore = this.wanted
      this.wanted = new Map()
      this.wantedPages.clear()
      let thrown: {error: unknown} | undefined
      try {
        await run()
        // (one that is gone is news too, even if its types stay)
        if ([...this.compiled.keys()].some(_ => !this.used.has(_))) {
          this.isAnyDifferent = this.isBehind = true
        }
        this.compiled = this.used
        if (this.isBehind) {
          this.left.forEach((types, path) => this.replace(path, types))
          this.isBehind = false
        }
        this.removeOldOutputs()
        for (const [key, page] of this.pages) {
          if (!this.wantedPages.has(key)) {
            clearTimeout(page.timer)
            this.pages.delete(key)
          }
        }
      } catch (error) {
        if (!this.isStarted && !this.goesOn) {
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
      if (!this.watchers.size && !this.pages.size) {
        this.fatal ??= new Error('The system does not let json2ts watch any of the folders that the schemas are in.')
      }
      if (this.fatal) {
        throw this.fatal
      }
      if (this.firstChange === undefined || !this.isStarted || performance.now() - since > MAX_SILENCE_MS) {
        this.tell(thrown, duration)
        this.isStarted = true
        await this.nextChange()
        since = this.firstChange ?? performance.now()
      }
      await this.quiet()
    }
  }

  /** Watches all that is in a directory, but not in those below it */
  watchDirectory(directory: string): void {
    const real = this.watchPath(directory)
    if (real !== undefined) {
      this.watch(real, 'all')
    }
  }

  /** Watches the directory that all schemas are below. `watchDirectory` has to be called for each one in it too */
  watchTree(directory: string): void {
    const real = this.watchPath(directory)
    if (real !== undefined) {
      this.watch(real, 'all', CAN_WATCH_TREES)
    }
  }

  /**
   * Watches each step of the way to a file or directory, through links too: any can be moved, or not be there yet.
   * Returns where it leads, if anywhere.
   */
  watchPath(path: string, links = 0): string | undefined {
    path = resolve(path)
    const parent = dirname(path)
    if (parent === path) {
      return path
    }
    if (!this.realPaths.has(path)) {
      this.realPaths.set(path, undefined) // (links can go round in circles)
      const realParent = this.watchPath(parent, links)
      this.realPaths.set(path, realParent && this.watchStep(realParent, basename(path), links))
    }
    return this.realPaths.get(path)
  }

  private watchStep(parent: string, name: string, links: number): string | undefined {
    const path = join(parent, name)
    // What the working directory is in can't be replaced without it. (And those are busy, as is the root)
    const isRoot = dirname(parent) === parent
    if (!isBelow(path, process.cwd()) && !(isRoot && isDirectory(path))) {
      this.watch(parent, new Set([fold(name)]))
    }
    try {
      if (!lstatSync(path).isSymbolicLink()) {
        return path
      }
      return links < MAX_LINKS ? this.watchPath(resolve(parent, readlinkSync(path)), links + 1) : undefined
    } catch {
      return undefined
    }
  }

  /** Has the next runs follow what is at a URL. Until it changes, they get the same from `inputAt` */
  async watchUrl(file: Files[number], read: () => Promise<Input>): Promise<void> {
    const key = pageKey(file)
    this.wantedPages.add(key)
    let page = this.pages.get(key)
    if (page) {
      page.read = read
    } else {
      page = {read, first: Promise.resolve(), version: 0, failures: 0, sameFailures: 0, retries: 0, untilRetry: 1}
      this.pages.set(key, page)
      page.first = this.readFirst(key, page)
    }
    await page.first
  }

  private async readFirst(key: string, page: Page): Promise<void> {
    try {
      page.input = await page.read()
    } catch (error) {
      page.error = error as Error
    }
    this.poll(key, page, POLL_MS)
  }

  /** What was at a URL when it was last downloaded. Throws if it couldn't be */
  inputAt(file: Files[number]): Input {
    const {input, error} = this.pages.get(pageKey(file))!
    if (error) {
      throw error
    }
    return input!
  }

  /** Downloads it again after `wait` milliseconds, and so on */
  private poll(key: string, page: Page, wait: number): void {
    const isWanted = () => this.pages.get(key) === page
    if (!isWanted()) {
      return
    }
    page.timer = setTimeout(async () => {
      const start = performance.now()
      const before = page.version
      let wait = POLL_MS
      try {
        const input = await page.read()
        wait = Math.min(Math.max(POLL_MS, (performance.now() - start) * POLL_FACTOR), MAX_POLL_MS)
        page.failures = page.sameFailures = 0
        if (page.error || !isSameInput(page.input!, input)) {
          page.input = input
          page.error = undefined
          page.retries = 0
          page.untilRetry = 1
          page.version++
        }
      } catch (error) {
        const failure = String(error)
        page.failures++
        page.sameFailures = page.failure === failure ? page.sameFailures + 1 : 1
        page.failure = failure
        // (one that is told already gives way to another only if that stays the same)
        const count = page.error ? page.sameFailures : page.failures
        if (count >= MAX_FAILURES && String(page.error) !== failure) {
          page.error = error as Error
          page.version++
        }
      }
      // (what its `$ref`s lead to may be there by now)
      const isUnread = [...this.compiled.values()].some(_ => _.read.has(key) && isDownloadError(_))
      const isRetry = !page.error && isUnread && --page.untilRetry <= 0
      if (isRetry) {
        page.untilRetry = Math.min(2 ** ++page.retries, MAX_RETRY_POLLS)
      }
      if (isWanted() && (page.version !== before || isRetry)) {
        this.onChange(key)
      }
      this.poll(key, page, wait)
    }, wait)
  }

  /** Watches each directory that files matching a glob can be in. `base` is where the glob starts from */
  async watchGlob(pattern: string, base: string): Promise<void> {
    this.watchTree(base)
    // `a/*/b/*.json` is in `a`, `a/*` and `a/*/b`. If a slash is part of a choice, it could be anywhere
    const segments = pattern.split('/')
    if (!segments[segments.length - 1].includes('**')) {
      segments.pop()
    }
    const isSimple = !pattern.startsWith('!') && segments.every(_ => _.split(/[{(]/).length === _.split(/[})]/).length)
    const options = {absolute: true, expandDirectories: false, onlyDirectories: true}
    const list = () =>
      isSimple
        ? glob(segments.map((_, i) => segments.slice(0, i + 1).join('/')).filter(Boolean), options)
        : glob('**', {...options, cwd: base, dot: true})
    // (again if there is a new one, as something may have been made in it before it was watched)
    const seen = new Set<string>()
    for (let count = -1; count !== seen.size;) {
      count = seen.size
      for (const directory of await list()) {
        if (isBelow(resolve(base), resolve(directory))) {
          this.watchWithLinks(directory, seen)
        }
      }
    }
  }

  /** A glob goes through links to directories, but doesn't list them. (Watching one too many does no harm) */
  private watchWithLinks(directory: string, seen: Set<string>): void {
    const real = this.watchPath(directory)
    if (real === undefined || seen.has(real)) {
      return
    }
    seen.add(real)
    this.watch(real, 'all')
    try {
      readdirSync(real, {withFileTypes: true})
        .filter(_ => _.isSymbolicLink() && isDirectory(join(real, _.name)))
        .forEach(_ => this.watchWithLinks(join(real, _.name), seen))
    } catch {
      // (the glob passes over a directory that it can't read, too)
    }
  }

  /**
   * What `compile` gives for `files`, or gave the last time if nothing that it read has changed. Undefined if it
   * failed. It has to use the options that it is passed, which tell this what `$ref`s lead to.
   *
   * @param isOnline whether it may work the next time if it fails, though no file has changed
   */
  async compile<T>(
    files: Files,
    options: Partial<Options>,
    compile: (options: Partial<Options>) => Promise<T>,
    isOnline = false,
  ): Promise<T | undefined> {
    let key = JSON.stringify([this.generation, files])
    while (this.claimed.has(key)) {
      key += ' ' // (two entries of a config can have the same files, with other options)
    }
    this.claimed.add(key)
    const before = this.compiled.get(key)
    const isUnchanged =
      before !== undefined && [...before.read].every(([file, fingerprint]) => this.fingerprint(file) === fingerprint)
    const isSame = isUnchanged && !(before.isOnline && before.error !== undefined && this.hasChanged(before))
    const compiled = isSame ? before : await this.compileAgain(files, options, compile, isOnline)
    // (at a URL, much can change that no type depends on, such as the time)
    const isSameResult = !!before && 'result' in before && 'result' in compiled && before.result === compiled.result
    const isSameOnline = isSameResult && files.some(_ => this.pages.has(pageKey(_)))
    const isFixed = before?.error !== undefined && compiled.error === undefined
    this.isBehind ||= isFixed || (!isUnchanged && !isSameOnline)
    if (compiled.isOnline && before?.isErrorTold && String(before.error) === String(compiled.error)) {
      compiled.isErrorTold = true // it was only tried again
    } else {
      this.isAnyDifferent ||= !isSame && !isSameOnline
    }
    this.used.set(key, compiled)
    if (compiled.error !== undefined) {
      // The types stay as they were
      files.forEach(([, output]) => this.current.add(realPath(output) ?? resolve(output)))
    }
    return compiled.result as T | undefined
  }

  /** Whether a file that was read for it was saved, even if that made no difference */
  private hasChanged({read}: Compiled): boolean {
    return (
      this.changedBefore.has(undefined) ||
      [...read.keys()].some(_ => this.changedBefore.has(this.pages.has(_) ? _ : this.watchPath(_)))
    )
  }

  private async compileAgain(
    files: Files,
    options: Partial<Options>,
    compile: (options: Partial<Options>) => Promise<unknown>,
    isOnline: boolean,
  ): Promise<Compiled> {
    const compiled: Compiled = {files, read: new Map(), isOnline, isErrorTold: false}
    const onRead = (file: string) => {
      if (!compiled.read.has(file)) {
        compiled.read.set(file, this.fingerprint(file))
      }
    }
    files.forEach(_ => onRead(this.pages.has(pageKey(_)) ? pageKey(_) : resolve(_[0])))
    const listener = new ReadListener(onRead, () => (compiled.isOnline = true))
    const {$refOptions} = options
    const resolvers = $refOptions?.resolve ?? {}
    try {
      compiled.result = await compile({
        ...options,
        // (`false` switches all of them off)
        $refOptions:
          typeof resolvers === 'object'
            ? {
                ...$refOptions,
                resolve: {...resolvers, watch: {order: -1, canRead: listener, read: '', [OnlyListens]: true}},
              }
            : $refOptions,
      })
    } catch (error) {
      compiled.error = error
    }
    return compiled
  }

  /** Writes types, unless they are there already, so that what watches those sees no change */
  write(path: string, types: string): void {
    const before = realPath(path)
    if (textOf(path) !== types) {
      if (before !== undefined && this.outputs.get(before) === types) {
        // Somebody changed them since, such as a formatter. That stays if this run finds that no schema changed: macOS
        // can tell about a change late, when its types are written already
        this.left.set(path, types)
      } else {
        this.replace(path, types)
      }
    }
    const real = before ?? realPath(path) ?? resolve(path)
    this.outputs.set(real, types)
    this.current.add(real)
  }

  private replace(path: string, types: string): void {
    try {
      writeFileSync(path, types)
    } catch (error) {
      this.isBehind = true // (there may be half of it)
      throw error
    }
    this.updated.add(path)
  }

  /** Whether this process wrote the types at `path`. (Not by their path, as they may have been moved with a folder) */
  hasWritten(path: string): boolean {
    const types = textOf(path)
    return [...this.outputs.values()].some(_ => _ === types)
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

  private tell(thrown: {error: unknown} | undefined, duration: number): void {
    const failed = [...this.used.values()].filter(_ => _.error !== undefined)
    const all = new Map(failed.map(_ => [String(_.error), _.error]))
    this.onRun([...all.values(), ...(thrown ? [thrown.error] : [])])
    const thrownBefore = this.thrownBefore
    this.thrownBefore = thrown && String(thrown.error)
    if (this.isRecheck && this.thrownBefore === thrownBefore) {
      thrown = undefined // it's told already
    }
    // (a file that many schemas refer to gives each of them the same error)
    const errors = new Map(failed.filter(_ => !_.isErrorTold).map(_ => [String(_.error), _.error]))
    errors.forEach(_ => this.printError(_))
    failed.forEach(_ => (_.isErrorTold = true))
    if (thrown) {
      this.printError(thrown.error)
    }
    const isNews =
      this.isAnyDifferent ||
      this.updated.size > 0 ||
      this.removed.size > 0 ||
      !!thrown ||
      thrownBefore !== this.thrownBefore
    if (isNews) {
      const schemas = [...this.used.values()].reduce((sum, _) => sum + (_.error === undefined ? _.files.length : 0), 0)
      const changes = [
        this.updated.size && `updated ${nameOrCount(this.updated, 'files')}`,
        this.removed.size && `removed ${nameOrCount(this.removed, 'files')}`,
      ].filter(Boolean)
      const done =
        !this.isStarted && !thrown ? `compiled ${count(schemas, 'schema')}` : changes.join(', ') || 'no types changed'
      // (compiled together, none of them get types if one is wrong)
      const because =
        failed.length &&
        (failed[0].files.length > 1
          ? 'because of the error above'
          : `errors in ${nameOrCount(new Set(failed.map(_ => toShown(_.files[0][0]))), 'schemas')}`)
      const line = [done, because].filter(Boolean).join(', ')
      console.log(
        `${new Date().toTimeString().slice(0, 8)} ${line[0].toUpperCase()}${line.slice(1)} (${Math.round(duration)} ms)` +
          (this.isStarted ? '' : '. Watching for changes.'),
      )
    }
    this.isAnyDifferent = false
    this.updated.clear()
    this.removed.clear()
  }

  /** Waits for a change, or until it's time to look for one that was lost */
  private async nextChange(): Promise<void> {
    if (this.firstChange === undefined) {
      const wait = this.untilRecheck()
      await new Promise<void>(done => {
        const timer = wait === Infinity ? undefined : setTimeout(done, Math.max(wait, 0))
        this.wake = () => {
          clearTimeout(timer)
          done()
        }
      })
    }
  }

  private untilRecheck(): number {
    return this.restarted === undefined || RECHECK_MS === undefined
      ? Infinity
      : this.restarted + RECHECK_MS - performance.now()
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

  private onChange(path: string | undefined): void {
    this.changed.add(path)
    this.lastChange = performance.now()
    this.firstChange ??= this.lastChange
    this.wake?.()
  }

  /** Something happened to `name` in `directory`, says the watcher for `watched` */
  private onEvent(directory: string, type: string, name: string, watched: string): void {
    const isWanted = [this.wanted, this.wantedBefore].some(_ => {
      const names = _.get(directory)
      return names === 'all' || names?.has(fold(name))
    })
    // (a directory that is moved or deleted gets an event with its own name)
    const isItself = directory === watched && name === basename(watched)
    if (isEditorFile(name) || !(isWanted || isItself)) {
      return
    }
    if (type === 'rename') {
      // What was watched may be elsewhere now, with another directory in its place
      const paths = [join(directory, name), ...(isItself ? [watched] : [])]
      for (const other of this.watchers.keys()) {
        if (paths.some(_ => isBelow(_, other))) {
          this.unwatch(other)
        }
      }
    }
    this.onChange(join(directory, name))
  }

  private want(directory: string, names: Names): void {
    const others = this.wanted.get(directory)
    this.wanted.set(directory, names === 'all' || others === 'all' ? 'all' : new Set([...names, ...(others ?? [])]))
  }

  /** `directory` is a real path */
  private watch(directory: string, names: Names, isTree = false): void {
    this.want(directory, names)
    if (this.watchers.has(directory) || [...this.trees].some(_ => isBelow(_, directory))) {
      return
    }
    try {
      const watcher = watch(directory, {recursive: isTree}, (type, path) =>
        path === null
          ? this.onChange(undefined)
          : this.onEvent(resolve(directory, dirname(path)), type, basename(path), directory),
      )
      this.watchers.set(directory, watcher)
      this.restarted = performance.now()
      if (isTree) {
        this.trees.add(directory)
      }
      // (as on Windows, when the directory is deleted)
      watcher.on('error', (error: NodeJS.ErrnoException) => {
        this.setFatal(error)
        if (this.watchers.get(directory) === watcher) {
          this.unwatch(directory)
        }
        this.onChange(undefined)
      })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EACCES') {
        this.unwatchable.add(directory)
      }
      this.setFatal(error as NodeJS.ErrnoException)
    }
  }

  /** (one that can be entered, but not listed) */
  private warnIfUnwatchable(directory: string): void {
    if (this.unwatchable.has(directory) && !this.warned.has(directory)) {
      this.warned.add(directory)
      console.error(`warning: changes in "${directory}" go unnoticed, as you don't have the permission to list it`)
    }
  }

  private setFatal(error: NodeJS.ErrnoException): void {
    if (FATAL_CODES.includes(error.code ?? '')) {
      this.fatal ??= error
    }
  }

  private unwatch(directory: string): void {
    this.watchers.get(directory)?.close()
    this.restarted = performance.now()
    this.watchers.delete(directory)
    this.trees.delete(directory)
  }

  /** Tells whether a file has changed. (By its contents: times are too coarse for two changes in a row) */
  private fingerprint(file: string): string {
    const page = this.pages.get(file)
    if (page) {
      return String(page.version)
    }
    const real = this.watchPath(file)
    if (real !== undefined) {
      this.warnIfUnwatchable(dirname(real))
    }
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
  constructor(
    private readonly onRead: (file: string) => void,
    private readonly onURL: () => void,
  ) {
    super('')
  }
  [Symbol.search](url: string): number {
    if (!/^[a-z][a-z\d+.-]+:/i.test(url)) {
      try {
        this.onRead(fileURLToPath(`file://${url.replace(/^(?!\/)/, '/')}`))
      } catch {
        // (no path that a file can have)
      }
    } else {
      this.onURL()
    }
    return -1
  }
}

/** The backups, locks and half-written copies that editors put next to a file while it is open or being saved */
export function isEditorFile(path: string): boolean {
  return /~$|^#.*#$|^\.#|^\..*\.sw[a-z]$|^4913$|\.tmp$|\.(json\w*|ya?ml)\.tmp[.-]|___jb_\w+___$/.test(basename(path))
}

/** (a link that a storage service signs has another query each time) */
function isSameInput(a: Input, b: Input): boolean {
  return toShown(a.location) === toShown(b.location) && isDeepStrictEqual(a.data, b.data)
}

function isDownloadError({error, isOnline}: Compiled): boolean {
  return isOnline && error instanceof RefError && error.cause !== undefined
}

/** (each output has its own, as it can be downloaded with other headers) */
function pageKey([schema, output]: Files[number]): string {
  return JSON.stringify([schema, output])
}

/** Systems differ on whether case counts in the name of a file, and on how they write accents */
function fold(name: string): string {
  return name.normalize('NFC').toLowerCase()
}

function isBelow(directory: string, path: string): boolean {
  return path === directory || path.startsWith(directory.endsWith(sep) ? directory : directory + sep)
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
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
