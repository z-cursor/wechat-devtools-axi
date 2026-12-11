import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { AxiError } from '../errors.js'
import { checkRef } from '../refs.js'
import type {
  CdpStatus,
  ConsoleRecord,
  NetworkRecord,
  NodeInfo,
  OpenResult,
  PageInfo,
  SessionStatus,
  Snapshot,
} from '../types.js'
import { quitDevTools } from './cdp.js'
import { AutomatorCdp, type AutomatorCdpLike } from './automator-cdp.js'
import type {
  ActionResult,
  AssertResult,
  CompileResult,
  Driver,
  NetworkQuery,
  OpenOptions,
  ShotResult,
} from './types.js'

/* ------------------------------------------------------------------ *
 * Minimal structural types for miniprogram-automator.
 *
 * We describe only the API surface this driver uses, so the driver can
 * be tested with a fake automator and does not depend on the package's
 * private type declarations at build time.
 * ------------------------------------------------------------------ */

export interface ElementLike {
  tagName: string
  text(): Promise<string>
  attribute(name: string): Promise<string>
  value(): Promise<unknown>
  input?(value: string): Promise<void>
  tap(): Promise<void>
  $(selector: string): Promise<ElementLike | null>
  $$(selector: string): Promise<ElementLike[]>
}

export interface PageLike {
  path: string
  query?: unknown
  $(selector: string): Promise<ElementLike | null>
  $$(selector: string): Promise<ElementLike[]>
  waitFor(condition: string | number | Function): Promise<void>
  callMethod(name: string, ...args: unknown[]): Promise<unknown>
  data(path?: string): Promise<unknown>
}

export interface MiniProgramLike {
  currentPage(): Promise<PageLike | undefined>
  pageStack(): Promise<PageLike[]>
  reLaunch(url: string): Promise<PageLike | undefined>
  navigateBack(): Promise<PageLike | undefined>
  evaluate(appFunction: Function | string, ...args: unknown[]): Promise<unknown>
  screenshot(options?: { path?: string }): Promise<string | void>
  on(event: string, listener: (...args: any[]) => void): unknown
  send(method: string, params?: unknown): Promise<any>
  disconnect(): Promise<void>
  /** Automator CDP bridge (App.CDPEnable / App.CDPCommand); absent on old builds. */
  CDP?(): AutomatorCdpLike
}

export interface LaunchOptions {
  cliPath: string
  projectPath: string
  port?: number
  trustProject?: boolean
  timeout?: number
}

export interface AutomatorLike {
  launch(options: LaunchOptions): Promise<MiniProgramLike>
  connect(options: { wsEndpoint: string }): Promise<MiniProgramLike>
  /**
   * Find an automation server that is already listening inside a running
   * DevTools. `cli auto` returns success without opening a new port when the
   * IDE is already running, so a bridge restart must re-attach to the old one.
   */
  discover?(projectPath: string): Promise<{ mini: MiniProgramLike; port: number } | null>
}

export interface AutomatorOptions {
  automator?: AutomatorLike
  cliPath?: string
  /** Skip the filesystem check for cliPath. Used by tests with a fake automator. */
  skipCliCheck?: boolean
  home?: string
  sleep?: (ms: number) => Promise<void>
  now?: () => number
  /** Electron CDP capture. Defaults off when skipCliCheck is set (tests). */
  cdp?: boolean
  cdpPort?: number
  cdpRestart?: boolean
  exePath?: string
  /** Test hook: replaces the real quit-and-relaunch of WeChat DevTools. */
  restartIde?: () => Promise<void>
}

declare const wx: any

/* ------------------------------------------------------------------ *
 * Snapshot heuristics
 * ------------------------------------------------------------------ */

const TAGS = [
  'view',
  'text',
  'button',
  'input',
  'textarea',
  'editor',
  'image',
  'navigator',
  'scroll-view',
  'swiper',
  'swiper-item',
  'picker',
  'picker-view',
  'picker-view-column',
  'form',
  'label',
  'checkbox',
  'checkbox-group',
  'radio',
  'radio-group',
  'switch',
  'slider',
  'icon',
  'rich-text',
  'progress',
  'video',
  'canvas',
  'map',
  'movable-area',
  'movable-view',
  'cover-view',
  'cover-image',
  'web-view',
  'ad',
  'official-account',
  'open-data',
  'page-meta',
  'navigation-bar',
  'page-container',
  'share-element',
  'root-portal',
  'grid-view',
  'list-view',
  'sticky-header',
  'sticky-section',
  'match-media',
]

const KNOWN_TAGS = new Set(TAGS)

const SKIP_TAGS = new Set([
  'html',
  'head',
  'body',
  'page',
  'app',
  'script',
  'style',
  'link',
  'meta',
  'title',
  '#document',
  'shadow-root',
  'content',
  'slot',
  'webview',
  'devtools',
])

const MAX_NODES = 300
const MAX_ELEMENTS = 400
// The IDE itself gives up on a page command after ~10s; staying under that
// bound lets a dead page channel fail with our own, actionable error.
const DEFAULT_QUERY_TIMEOUT_MS = 8_000
// A fresh launch shows a splash page first. The simulator answers `Page.*`
// only after the app has left it; a query sent during that hand-over wedges
// the IDE page channel for the rest of the IDE session.
const PAGE_SETTLE_POLLS = 3
const PAGE_SETTLE_MAX_POLLS = 80
const DEFAULT_SPLASH_PATTERN = /(?:^|\/)(?:launch|splash|welcome|startup|loading)(?:[./]|$)/i
const MAX_CONSOLE = 500
const MAX_NETWORK = 400
const MAX_BODY = 8192

const SUBMIT_PATTERN = /搜索|提交|发送|确定|登录|submit|search|send|confirm|login/i

interface Scanned {
  node: NodeInfo
  element: ElementLike
}

/* ------------------------------------------------------------------ *
 * Driver
 * ------------------------------------------------------------------ */

export class AutomatorDriver implements Driver {
  private readonly automator: AutomatorLike
  private readonly options: AutomatorOptions
  private readonly sleep: (ms: number) => Promise<void>
  private readonly now: () => number

  private mini: MiniProgramLike | null = null
  private project: string | null = null
  private port = 9420
  private gen = 0
  private compiles = 0
  private startedAt = Date.now()
  private refs = new Map<string, ElementLike>()
  private lastPage: PageInfo | null = null
  private consoleRecords: ConsoleRecord[] = []
  private cdp: AutomatorCdp | null = null
  private cdpStatus: CdpStatus | null = null
  private titleCache = new Map<string, string>()
  /** Guards the single automatic IDE restart that a command may perform. */
  private recovering = false
  /** Options of the last successful `open`, replayed when recovering. */
  private lastOpenOptions: OpenOptions = {}

  constructor(automator: AutomatorLike, options: AutomatorOptions = {}) {
    this.automator = automator
    this.options = options
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)))
    this.now = options.now ?? Date.now
  }

  /* ---------------------------- lifecycle --------------------------- */

  async open(project: string, options: OpenOptions = {}): Promise<OpenResult> {
    const projectPath = path.resolve(project)
    if (!fs.existsSync(projectPath)) {
      throw new AxiError('PROJECT_NOT_FOUND', `project path does not exist: ${projectPath}`)
    }

    try {
      return await this.openProject(projectPath, options)
    } catch (error) {
      // A page channel that stopped answering survives `open`'s own reconnect:
      // only a fresh IDE process restores it. Restart once, then let a second
      // failure surface instead of looping.
      if (!isPageUnresponsive(error) || !this.canRestartIde()) throw error
      try {
        const result = await this.recoverSession(projectPath)
        return {
          ...result,
          recovered:
            'WeChat DevTools page channel stopped answering; restarted DevTools and reopened the project',
        }
      } catch (retryError) {
        if (isPageUnresponsive(retryError)) {
          throw new AxiError(
            'PAGE_UNRESPONSIVE',
            'WeChat DevTools page channel still does not answer after an automatic restart. ' +
              'Check the IDE window (project selected, simulator running), then run `wx-axi open` again.',
          )
        }
        throw retryError
      }
    }
  }

  private async openProject(projectPath: string, options: OpenOptions): Promise<OpenResult> {
    this.lastOpenOptions = { ...options }
    if (this.mini && this.project === projectPath) {
      const cdpWanted = options.cdp ?? this.options.cdp ?? !this.options.skipCliCheck
      const mustReopen =
        options.port !== undefined || (cdpWanted && this.cdpStatus?.available !== true)

      if (mustReopen) {
        await this.disconnect()
      } else {
        if (!cdpWanted) await this.stopCdp()
        try {
          const snapshot = await this.captureSnapshot()
          return {
            project: projectPath,
            page: snapshot.page,
            snapshot,
            compileMs: 0,
            reused: true,
            cdp: this.cdpSnapshot(),
          }
        } catch {
          // The IDE may have quit or the automation socket may be stale.
          // Drop it and open the project again below.
          await this.disconnect()
        }
      }
    }

    await this.disconnect()

    const cliPath = this.resolveCliPath()
    const started = this.now()

    // An IDE that is already running keeps its old automation server; calling
    // `cli auto` again reports success but never opens the requested port.
    // Re-attach to the live server before falling back to a fresh launch.
    let mini: MiniProgramLike | null = null
    let port = options.port ?? (await freePort())
    let reused = false

    if (!options.port && this.automator.discover) {
      const found = await this.automator.discover(projectPath).catch(() => null)
      if (found) {
        mini = found.mini
        port = found.port
        reused = true
      }
    }

    const failLaunch = (error: unknown): AxiError =>
      new AxiError(
        'LAUNCH_FAILED',
        `failed to launch WeChat DevTools: ${messageOf(error)}\n` +
          'Set WX_AXI_CLI to the path of cli.bat (Windows) or cli (macOS).',
      )

    if (!mini) {
      try {
        mini = await this.automator.launch({
          cliPath,
          projectPath,
          port,
          trustProject: true,
          timeout: 120_000,
        })
      } catch (error) {
        // `cli auto` reports success but never opens the automation port while
        // an IDE is already running, so a stale IDE has to be recycled once.
        if (!/already (?:started|running)/i.test(messageOf(error))) {
          throw failLaunch(error)
        }
        await quitDevTools(cliPath)
        port = await freePort()
        try {
          mini = await this.automator.launch({
            cliPath,
            projectPath,
            port,
            trustProject: true,
            timeout: 120_000,
          })
        } catch (retryError) {
          throw failLaunch(retryError)
        }
      }
    }

    this.mini = mini
    this.project = projectPath
    this.port = port
    this.startedAt = this.now()
    this.gen = 0
    this.refs.clear()
    this.consoleRecords = []
    this.titleCache.clear()
    if (!reused) this.compiles += 1

    try {
      this.listen(mini)
      // Network capture rides the automator CDP bridge, so it starts once the
      // socket is live rather than before the IDE launches.
      await this.startCapture(options)
      await this.ensureNetworkCapture().catch(() => {
        // Network capture is best effort; `network` reports the failure.
      })

      const page = await this.requirePage()
      this.lastPage = this.pageInfo(page)
      const settled = await this.waitForPageSettled()
      this.lastPage = this.pageInfo(settled)
      const snapshot = await this.captureSnapshot()

      return {
        project: projectPath,
        page: snapshot.page,
        snapshot,
        compileMs: Math.max(0, this.now() - started),
        reused,
        cdp: this.cdpSnapshot(),
      }
    } catch (error) {
      await this.disconnect()
      throw error
    }
  }

  async attach(options: OpenOptions = {}): Promise<OpenResult> {
    if (!this.mini) {
      const wsEndpoint =
        process.env.WX_AXI_WS ??
        (options.port ? `ws://127.0.0.1:${options.port}` : null)
      if (!wsEndpoint) {
        throw new AxiError(
          'NO_SESSION',
          'no automator session in this bridge; run `wx-axi open <project>` or `wx-axi attach --port 9420`',
        )
      }
      try {
        this.mini = await this.automator.connect({ wsEndpoint })
      } catch (error) {
        throw new AxiError(
          'ATTACH_FAILED',
          `could not attach to ${wsEndpoint}: ${messageOf(error)}`,
        )
      }
      this.project = '(attached)'
      if (options.port) this.port = options.port
      this.listen(this.mini)
      await this.startCapture(options)
      await this.ensureNetworkCapture().catch(() => {
        // Best effort.
      })
    }

    const page = await this.requirePage()
    this.lastPage = this.pageInfo(page)
    const settled = await this.waitForPageSettled()
    this.lastPage = this.pageInfo(settled)
    const snapshot = await this.snapshot()
    return {
      project: this.project ?? '(attached)',
      page: snapshot.page,
      snapshot,
      compileMs: 0,
      reused: true,
      cdp: this.cdpSnapshot(),
    }
  }

  async compile(): Promise<CompileResult> {
    return this.withRecovery(() => this.runCompile())
  }

  private async runCompile(): Promise<CompileResult> {
    const mini = this.requireMini()
    const page = await this.requirePage()
    const started = this.now()
    let note: string | undefined

    try {
      // The automator protocol does not document a compile method, but some
      // IDE builds expose Tool.recompile. Probe it, then fall back to a
      // page reload (DevTools recompiles on file change).
      await withTimeout(mini.send('Tool.recompile'), 5_000, 'Tool.recompile timed out')
      note = 'recompiled via Tool.recompile'
    } catch {
      // The page object can be transiently empty while the simulator
      // reloads (for example after project config changes).
      const current = await this.requirePage().catch(() => page)
      const route = current.path || ''
      if (route) {
        const url = route.startsWith('/') ? route : `/${route}`
        await mini.reLaunch(url)
        note = 'page reloaded; DevTools compiles on file change (Tool.recompile unavailable)'
      } else {
        note = 'compile is unavailable on this DevTools build; no active page to reload'
      }
    }

    await this.sleep(600)
    this.compiles += 1
    const snapshot = await this.captureSnapshot()
    return { ok: true, ms: Math.max(0, this.now() - started), page: snapshot.page, note }
  }

  async close(): Promise<void> {
    await this.disconnect()
  }

  private async disconnect(): Promise<void> {
    const mini = this.mini
    this.mini = null
    this.project = null
    this.lastPage = null
    this.refs.clear()
    await this.stopCdp()
    if (!mini) return
    try {
      // Keep the IDE window open; only drop the automation socket.
      await mini.disconnect()
    } catch {
      // Already gone.
    }
  }

  private canRestartIde(): boolean {
    if (isTruthyEnv('WX_AXI_NO_AUTO_RESTART')) return false
    return Boolean(this.options.restartIde) || !this.options.skipCliCheck
  }

  private canAutoRecover(): boolean {
    return (
      !this.recovering &&
      this.canRestartIde() &&
      Boolean(this.project) &&
      this.project !== '(attached)'
    )
  }

  /**
   * Restart WeChat DevTools and reopen the project in this same bridge.
   *
   * A wedged page channel is IDE-process state: the automation socket and the
   * app-service channel keep working, so only a fresh IDE restores `Page.*`.
   * `recovering` makes the whole recovery single-shot, including the snapshot
   * that `openProject` takes on its way back.
   */
  private async recoverSession(projectPath: string | null = this.project): Promise<OpenResult> {
    if (!projectPath || projectPath === '(attached)') {
      throw new AxiError(
        'PAGE_UNRESPONSIVE',
        'the DevTools page channel died and this session has no project to reopen; ' +
          'run `wx-axi open <project>` again',
      )
    }

    this.recovering = true
    try {
      await this.disconnect()
      await this.restartDevTools()
      return await this.openProject(projectPath, this.lastOpenOptions)
    } finally {
      this.recovering = false
    }
  }

  /** Recover a dead page channel, then retry a read-only command once. */
  private async withRecovery<T>(run: () => Promise<T>): Promise<T> {
    try {
      return await run()
    } catch (error) {
      if (!isPageUnresponsive(error) || !this.canAutoRecover()) throw error
      await this.recoverSession()
      return await run()
    }
  }

  /**
   * Recover a dead page channel during an action without replaying the action.
   *
   * The tap/input may already have landed on the page that the restart throws
   * away, so replaying it could double-apply the action; the caller gets a
   * refreshed session plus an explicit "did not apply" error instead.
   */
  private async withActionRecovery<T>(action: string, run: () => Promise<T>): Promise<T> {
    try {
      return await run()
    } catch (error) {
      if (!isPageUnresponsive(error) || !this.canAutoRecover()) throw error
      await this.recoverSession()
      throw new AxiError(
        'ACTION_LOST',
        `the IDE page channel died during "${action}"; DevTools was restarted and the project reopened, ` +
          'so that action did not apply to the restored page. Run `wx-axi snapshot` and retry.',
      )
    }
  }

  /** Bound one automator call; a timeout means the page channel is dead. */
  private bounded<T>(promise: Promise<T>, label: string): Promise<T> {
    return withTimeout(promise, queryTimeoutMs(), label).catch((error) => {
      if (error instanceof AxiError && error.code === 'TIMEOUT') {
        throw new AxiError(
          'PAGE_UNRESPONSIVE',
          'WeChat DevTools accepted the automation connection but its page channel stopped answering ' +
            `(${error.message}). Quit WeChat DevTools, reopen the project, then retry: ` +
            'snapshot, tap, and fill cannot run while that channel is dead.',
        )
      }
      throw error
    })
  }

  private async restartDevTools(): Promise<void> {
    if (this.options.restartIde) {
      await this.options.restartIde()
      return
    }

    let cliPath: string | undefined
    try {
      cliPath = this.resolveCliPath()
    } catch {
      cliPath = undefined
    }
    await quitDevTools(cliPath)
  }

  /* ------------------------- network capture ------------------------ */

  private async startCapture(options: OpenOptions): Promise<void> {
    // `skipCliCheck` is the test/fake-automator switch: fakes have no CDP bridge.
    const enabled = options.cdp ?? this.options.cdp ?? !this.options.skipCliCheck
    if (!enabled) {
      await this.stopCdp()
      return
    }

    await this.stopCdp()
    const capture = new AutomatorCdp()
    this.cdp = capture
    try {
      await capture.start(this.requireMini())
    } catch (error) {
      this.cdpStatus = {
        port: 0,
        available: false,
        targets: 0,
        attached: [],
        launched: false,
        error: messageOf(error),
      }
      return
    }
    this.cdpStatus = capture.status()
  }

  private async stopCdp(): Promise<void> {
    const capture = this.cdp
    this.cdp = null
    this.cdpStatus = null
    capture?.stop()
  }

  private cdpSnapshot(): CdpStatus | undefined {
    return this.cdp ? this.cdp.status() : this.cdpStatus ?? undefined
  }

  /* ---------------------------- snapshot ---------------------------- */

  async snapshot(): Promise<Snapshot> {
    return this.withRecovery(() => this.captureSnapshot())
  }

  private async captureSnapshot(): Promise<Snapshot> {
    const page = await this.requirePage()
    this.gen += 1
    this.refs.clear()

    const scanned = await this.scan(page)
    const nodes: NodeInfo[] = []
    for (let index = 0; index < scanned.length; index += 1) {
      const id = `r${index + 1}`
      this.refs.set(id, scanned[index].element)
      nodes.push({ ...scanned[index].node, id })
    }

    const info = this.pageInfo(page)
    this.lastPage = info
    return { page: info, nodes, gen: this.gen }
  }

  /**
   * Snapshot the page an action landed on.
   *
   * Navigation after a tap can finish after the action's own settle window, so
   * re-check the active route and re-capture when the page moved. Without this,
   * `tap` returns refs for the page it just left and the next command hits
   * STALE_REF.
   */
  private async settleSnapshot(): Promise<Snapshot> {
    // A capture taken mid-navigation can hit a page the IDE is already
    // replacing, which wedges the page channel. Settle the route first.
    await this.waitForPageSettled()
    let snapshot = await this.captureSnapshot()
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const page = await this.requirePage().catch(() => null)
      if (!page || page.path === snapshot.page.path) return snapshot
      await this.waitForPageSettled()
      snapshot = await this.captureSnapshot()
    }
    return snapshot
  }

  async tap(ref: string): Promise<ActionResult> {
    const id = checkRef(ref, this.gen)
    const display = displayRef(ref)
    const element = this.refs.get(id)
    if (!element) {
      throw new AxiError(
        'STALE_REF',
        `ref ${display} is not in the current snapshot; run \`wx-axi snapshot\` to refresh refs`,
      )
    }

    return this.withActionRecovery(`tap ${display}`, async () => {
      const page = await this.requirePage()
      const before = page.path
      try {
        await this.bounded(element.tap(), `tap ${display}`)
      } catch (error) {
        if (isPageUnresponsive(error)) throw error
        throw new AxiError(
          'STALE_REF',
          `ref ${display} could not be tapped (${messageOf(error)}); run \`wx-axi snapshot\` to refresh refs`,
        )
      }

      await this.settle(before)
      const snapshot = await this.settleSnapshot()
      return { action: `tap ${display}`, page: snapshot.page, snapshot }
    })
  }

  async fill(ref: string, text: string, submit = false): Promise<ActionResult> {
    const id = checkRef(ref, this.gen)
    const display = displayRef(ref)
    const element = this.refs.get(id)
    if (!element) {
      throw new AxiError(
        'STALE_REF',
        `ref ${display} is not in the current snapshot; run \`wx-axi snapshot\` to refresh refs`,
      )
    }

    return this.withActionRecovery(`fill ${display}`, async () => {
      const input = await this.resolveInput(element)
      if (!input) {
        throw new AxiError(
          'NOT_INPUT',
          `ref ${display} (${element.tagName}) is not an input; run \`wx-axi snapshot\` and pick a textbox`,
        )
      }

      try {
        await this.bounded(input.input!(text), `fill ${display}`)
      } catch (error) {
        if (isPageUnresponsive(error)) throw error
        throw new AxiError('FILL_FAILED', `could not fill ${display}: ${messageOf(error)}`)
      }
      await this.sleep(150)

      let note: string | undefined
      if (submit) {
        const page = await this.requirePage()
        const scanned = await this.scan(page)
        const target = scanned.find(
          ({ node }) => node.role === 'button' && SUBMIT_PATTERN.test(node.label),
        )
        if (target) {
          await this.bounded(target.element.tap(), `submit via "${target.node.label}"`)
          await this.settle(page.path)
          note = `submitted via "${target.node.label}"`
        } else {
          note = 'no submit button found; filled only'
        }
      }

      const snapshot = await this.settleSnapshot()
      return {
        action: `fill ${display}${submit ? ' --submit' : ''}`,
        page: snapshot.page,
        snapshot,
        note,
      }
    })
  }

  async back(): Promise<ActionResult> {
    return this.withActionRecovery('back', async () => {
      const mini = this.requireMini()
      const stack = await mini.pageStack().catch(() => [])
      if (stack.length <= 1) {
        throw new AxiError(
          'NO_HISTORY',
          'the current page is the only page in the stack; there is no page to go back to',
        )
      }
      try {
        await mini.navigateBack()
      } catch (error) {
        if (isPageUnresponsive(error)) throw error
        throw new AxiError('BACK_FAILED', `could not navigate back: ${messageOf(error)}`)
      }
      await this.sleep(400)
      const snapshot = await this.settleSnapshot()
      return { action: 'back', page: snapshot.page, snapshot }
    })
  }

  async pages(): Promise<Array<PageInfo & { active: boolean }>> {
    const mini = this.requireMini()
    const stack = await mini.pageStack()
    return stack.map((page, index) => ({
      ...this.pageInfo(page),
      active: index === stack.length - 1,
    }))
  }

  async assertText(text: string): Promise<AssertResult> {
    return this.withRecovery(() => this.runAssert(text))
  }

  private async runAssert(text: string): Promise<AssertResult> {
    const page = await this.requirePage()
    const scanned = await this.scan(page)
    const needle = text.toLowerCase()
    const matches = scanned
      .map(({ node }) => node)
      .filter(
        (node) =>
          node.label.toLowerCase().includes(needle) ||
          (node.value ?? '').toLowerCase().includes(needle),
      )
      .map((node) => node.label)

    return { text, count: matches.length, ok: matches.length > 0, matches }
  }

  /* ----------------------------- evidence --------------------------- */

  async console(errorsOnly = false): Promise<ConsoleRecord[]> {
    const records = [...this.consoleRecords].sort((a, b) => (a.at ?? 0) - (b.at ?? 0))
    return errorsOnly ? records.filter((record) => record.level === 'error') : records
  }

  async network(query: NetworkQuery = {}): Promise<NetworkRecord[]> {
    const mini = this.requireMini()
    await this.ensureNetworkCapture()

    let raw: unknown
    try {
      raw = await mini.evaluate(function () {
        const g = globalThis as any
        const records = g.__wxAxiNet || []
        return records.map(function (record: any) {
          return {
            id: record.id,
            method: record.method,
            url: record.url,
            status: record.status,
            ms: record.ms,
            body: record.body,
            at: record.t0,
          }
        })
      })
    } catch (error) {
      throw new AxiError(
        'NETWORK_UNAVAILABLE',
        `could not read wx.request records from the app service: ${messageOf(error)}`,
      )
    }

    if (!Array.isArray(raw)) return []
    const appRecords = raw.map(
      (item: any): NetworkRecord => ({
        id: String(item?.id ?? ''),
        method: String(item?.method ?? 'GET'),
        url: String(item?.url ?? ''),
        status: Number(item?.status ?? 0),
        ms: Number(item?.ms ?? 0),
        body: typeof item?.body === 'string' ? item.body : undefined,
        at: Number(item?.at ?? 0) || undefined,
        source: 'app',
      }),
    )

    // CDP bodies arrive after `loadingFinished`; give them a moment.
    await this.cdp?.drain(400)

    const grep = query.grep?.toLowerCase()
    return mergeNetwork(appRecords, this.cdp?.network() ?? [])
      .filter(
        (record) =>
          !grep ||
          record.url.toLowerCase().includes(grep) ||
          record.method.toLowerCase().includes(grep),
      )
      .slice(-MAX_NETWORK)
  }

  async shot(filePath?: string): Promise<ShotResult> {
    return this.withRecovery(() => this.runShot(filePath))
  }

  private async runShot(filePath?: string): Promise<ShotResult> {
    const mini = this.requireMini()
    const home =
      process.env.WX_AXI_HOME ??
      this.options.home ??
      path.join(os.homedir(), '.wechat-devtools-axi')
    const target = filePath ?? path.join(home, 'shots', `shot-${Date.now()}.png`)

    fs.mkdirSync(path.dirname(target), { recursive: true })
    await this.bounded(mini.screenshot({ path: target }), 'screenshot')
    const bytes = fs.statSync(target).size
    return { path: target, bytes }
  }

  status(): SessionStatus {
    return {
      driver: 'automator',
      project: this.project,
      page: this.lastPage,
      automatorPort: this.port,
      generation: this.gen,
      compiles: this.compiles,
      startedAt: this.startedAt,
      cdp: this.cdpSnapshot(),
    }
  }

  /* ----------------------------- internals -------------------------- */

  private requireMini(): MiniProgramLike {
    if (!this.mini) {
      throw new AxiError('NO_SESSION', 'no project is open; run `wx-axi open <project>` first')
    }
    return this.mini
  }

  private async requirePage(): Promise<PageLike> {
    const mini = this.requireMini()
    let page = await mini.currentPage().catch(() => undefined)
    for (let attempt = 0; !page && attempt < 10; attempt += 1) {
      await this.sleep(200)
      page = await mini.currentPage().catch(() => undefined)
    }
    if (!page) {
      throw new AxiError(
        'NO_PAGE',
        'the automator session has no active page; open a page in the DevTools simulator',
      )
    }
    return page
  }

  /**
   * Wait until the simulator is on a settled, non-splash page.
   *
   * `Page.*` calls issued while the app still shows its launch page wedge the
   * DevTools page channel for the whole IDE session, so this wait runs on the
   * App channel only (`currentPage`), which is safe at any point.
   */
  private async waitForPageSettled(): Promise<PageLike> {
    const splash = splashPattern()
    let page = await this.requirePage()
    let lastPath = page.path
    let stablePolls = 0

    for (let poll = 0; poll < splashWaitPolls(); poll += 1) {
      await this.sleep(250)
      const next = await this.requirePage().catch(() => null)
      if (!next) continue
      page = next
      if (next.path === lastPath) {
        stablePolls += 1
      } else {
        lastPath = next.path
        stablePolls = 0
      }
      if (stablePolls >= PAGE_SETTLE_POLLS && !splash.test(next.path)) return next
    }

    return page
  }

  private async settle(beforePath: string): Promise<void> {
    const mini = this.requireMini()
    const deadline = this.now() + 1_500
    while (this.now() < deadline) {
      const page = await mini.currentPage().catch(() => undefined)
      if (page && page.path !== beforePath) {
        await this.sleep(250)
        return
      }
      await this.sleep(100)
    }
    await this.sleep(150)
  }

  private async resolveInput(element: ElementLike): Promise<ElementLike | null> {
    if (typeof element.input === 'function') return element
    for (const selector of ['input, textarea', 'input', 'textarea']) {
      try {
        const child = await this.bounded(
          element.$(selector),
          `element.$(${JSON.stringify(selector)})`,
        )
        if (child && typeof child.input === 'function') return child
      } catch (error) {
        if (isPageUnresponsive(error)) throw error
        // Not a component with an input child.
      }
    }
    return null
  }

  private async queryAll(page: PageLike): Promise<ElementLike[]> {
    // `*` is the only selector that yields document order for the whole tree.
    // Some IDE builds reject it; fall back to a tag sweep.
    for (const selector of ['*', TAGS.join(', ')]) {
      const elements = await this.query(page, selector)
      if (elements && elements.length > 0) {
        return dedupeElements(elements).slice(0, MAX_ELEMENTS)
      }
    }

    const merged: ElementLike[] = []
    const seen = new Set<ElementLike>()
    for (const tag of TAGS) {
      const elements = await this.query(page, tag)
      if (!elements) continue
      for (const element of elements) {
        if (!seen.has(element)) {
          seen.add(element)
          merged.push(element)
        }
      }
    }
    return merged.slice(0, MAX_ELEMENTS)
  }

  /**
   * One bounded selector query.
   *
   * A wedged DevTools page channel never answers `Page.*`; the IDE only emits
   * `timeout waiting for automator response` after ~10s. Racing every fallback
   * selector against that turned a dead channel into minutes of apparent hang,
   * so a query timeout is surfaced as a dead channel instead of being retried
   * selector by selector.
   */
  private async query(page: PageLike, selector: string): Promise<ElementLike[] | null> {
    try {
      return await this.bounded(page.$$(selector), `page.$$(${JSON.stringify(selector)})`)
    } catch (error) {
      if (isPageUnresponsive(error)) throw error
      return null
    }
  }

  private async scan(page: PageLike): Promise<Scanned[]> {
    const elements = await this.queryAll(page)

    const scanned = await mapLimit(elements, 8, async (element): Promise<Scanned | null> => {
      const rawTag = String(element.tagName ?? '').toLowerCase()
      const tag = normalizeTag(rawTag)
      if (!tag || SKIP_TAGS.has(tag)) return null
      if (rawTag.startsWith('wx-') && !KNOWN_TAGS.has(tag)) return null

      const [text, className, placeholder, aria, alt] = await Promise.all([
        safe(() => element.text(), ''),
        safe(() => element.attribute('class'), ''),
        safe(() => element.attribute('placeholder'), ''),
        safe(() => element.attribute('aria-label'), ''),
        safe(() => element.attribute('alt'), ''),
      ])

      const role = roleFor(tag, className)
      const value = role === 'textbox' ? await safe(() => element.value(), undefined) : undefined
      const label = clean(text || placeholder || aria || alt || '')
      const valueText =
        value === undefined || value === null || typeof value === 'object'
          ? undefined
          : String(value)

      if (!label && !isInteractive(role) && role !== 'image') return null
      if (!label && valueText === undefined) return null

      return {
        node: {
          id: '',
          role,
          label: label || valueText || '',
          depth: 0,
          ...(valueText !== undefined ? { value: valueText } : {}),
        },
        element,
      }
    })

    const kept = scanned.filter((item): item is Scanned => item !== null)
    const nodes = filterContainers(kept.map((item) => item.node))
    const keep = new Set(nodes)
    return kept.filter((item) => keep.has(item.node)).slice(0, MAX_NODES)
  }

  private pageInfo(page: PageLike): PageInfo {
    const route = page.path || ''
    return { path: route, title: this.titleFor(route) }
  }

  private titleFor(route: string): string {
    const cached = this.titleCache.get(route)
    if (cached) return cached

    const cleanRoute = route.replace(/^\/+/, '')
    let title = ''
    if (this.project && this.project !== '(attached)') {
      try {
        const pageJson = path.join(this.project, `${cleanRoute}.json`)
        if (fs.existsSync(pageJson)) {
          const parsed = JSON.parse(fs.readFileSync(pageJson, 'utf8'))
          if (parsed?.navigationBarTitleText) title = String(parsed.navigationBarTitleText)
        }
        if (!title) {
          const appJson = path.join(this.project, 'app.json')
          if (fs.existsSync(appJson)) {
            const parsed = JSON.parse(fs.readFileSync(appJson, 'utf8'))
            const fallback = parsed?.window?.navigationBarTitleText
            if (fallback) title = String(fallback)
          }
        }
      } catch {
        // Fall through to the route.
      }
    }

    if (!title) title = cleanRoute.split('/').filter(Boolean).pop() ?? cleanRoute
    this.titleCache.set(route, title)
    return title
  }

  private listen(mini: MiniProgramLike): void {
    mini.on('console', (message: any) => {
      const type = String(message?.type ?? 'log').toLowerCase()
      const level: ConsoleRecord['level'] =
        type === 'error'
          ? 'error'
          : type === 'warn' || type === 'warning'
            ? 'warn'
            : type === 'info'
              ? 'info'
              : 'log'
      this.pushConsole(level, formatArgs(message?.args), this.now(), 'app')
    })

    mini.on('exception', (error: any) => {
      const text = [error?.message, error?.stack].filter(Boolean).join('\n')
      this.pushConsole('error', text || 'uncaught exception', this.now(), 'app')
    })
  }

  private pushConsole(
    level: ConsoleRecord['level'],
    text: string,
    at = this.now(),
    source: 'app' | 'cdp' = 'app',
  ): void {
    const clean = truncateText(text, 2_000)
    // The appservice event and the renderer CDP event often carry the same
    // line; this DevTools build also replays each app log once when
    // `App.enableLog` is sent. Collapse near-simultaneous identical lines.
    const duplicate = this.consoleRecords.some(
      (record) =>
        record.text === clean &&
        Math.abs((record.at ?? 0) - at) < (record.source === source ? 250 : 1_000),
    )
    if (duplicate) return

    this.consoleRecords.push({ level, text: clean, at, source })
    if (this.consoleRecords.length > MAX_CONSOLE) this.consoleRecords.shift()
  }

  private async ensureNetworkCapture(): Promise<void> {
    const mini = this.requireMini()
    let status: unknown
    try {
      status = await mini.evaluate(function () {
        const g = globalThis as any
        if (g.__wxAxiNet) return 'already'
        if (typeof wx === 'undefined' || typeof wx.request !== 'function') return 'no-request'

        const records: any[] = []
        g.__wxAxiNet = records
        const original = wx.request

        wx.request = function (options: any) {
          const opts = options || {}
          const record: any = {
            id: 'n' + (records.length + 1),
            method: String(opts.method || 'GET').toUpperCase(),
            url: String(opts.url || ''),
            status: 0,
            ms: 0,
            body: undefined,
            t0: Date.now(),
          }
          records.push(record)
          if (records.length > 200) records.shift()

          const success = opts.success
          const fail = opts.fail
          const complete = opts.complete

          opts.success = function (res: any) {
            try {
              record.status = (res && res.statusCode) || 0
              record.body = serialize(res && res.data)
            } catch {
              // Never break the app callback.
            }
            if (typeof success === 'function') return success.call(this, res)
          }
          opts.fail = function (err: any) {
            try {
              record.status = 0
              record.body = serialize(err)
            } catch {
              // Never break the app callback.
            }
            if (typeof fail === 'function') return fail.call(this, err)
          }
          opts.complete = function (res: any) {
            try {
              record.ms = Date.now() - record.t0
            } catch {
              // Ignore.
            }
            if (typeof complete === 'function') return complete.call(this, res)
          }

          return original.call(wx, opts)
        }

        return 'installed'

        function serialize(value: any): string {
          try {
            if (typeof value === 'string') return value.slice(0, 8192)
            const text = JSON.stringify(value)
            return typeof text === 'string' ? text.slice(0, 8192) : String(value)
          } catch {
            return String(value)
          }
        }
      })
    } catch (error) {
      throw new AxiError(
        'NETWORK_UNAVAILABLE',
        `could not install wx.request capture: ${messageOf(error)}`,
      )
    }

    if (status === 'no-request') {
      throw new AxiError(
        'NETWORK_UNAVAILABLE',
        'this project does not expose wx.request in the app service; network capture is unavailable',
      )
    }
  }

  private resolveCliPath(): string {
    if (this.options.cliPath) {
      if (this.options.skipCliCheck || fs.existsSync(this.options.cliPath)) {
        return this.options.cliPath
      }
      throw new AxiError(
        'DEVTOOLS_NOT_FOUND',
        `WX_AXI_CLI points to a missing file: ${this.options.cliPath}`,
      )
    }

    const localAppData = process.env.LOCALAPPDATA ?? ''
    const candidates = [
      process.env.WX_AXI_CLI,
      'D:\\微信web开发者工具\\cli.bat',
      'C:\\Program Files (x86)\\Tencent\\微信web开发者工具\\cli.bat',
      'C:\\Program Files\\Tencent\\微信web开发者工具\\cli.bat',
      localAppData ? path.join(localAppData, '微信开发者工具', 'cli.bat') : '',
      localAppData ? path.join(localAppData, 'Programs', '微信开发者工具', 'cli.bat') : '',
      '/Applications/wechatwebdevtools.app/Contents/MacOS/cli',
    ].filter((candidate): candidate is string => Boolean(candidate))

    for (const candidate of candidates) {
      if (fs.existsSync(candidate)) return candidate
    }

    throw new AxiError(
      'DEVTOOLS_NOT_FOUND',
      'WeChat DevTools CLI not found. Install WeChat DevTools, or set WX_AXI_CLI to the path of cli.bat (Windows) / cli (macOS).',
    )
  }
}

/* ------------------------------------------------------------------ *
 * Factory
 * ------------------------------------------------------------------ */

export async function createAutomatorDriver(options: AutomatorOptions = {}): Promise<Driver> {
  const automator = options.automator ?? loadAutomator()
  return new AutomatorDriver(automator, options)
}

/**
 * `miniprogram-automator`'s own `launch`/`connect` are unusable on current
 * DevTools builds:
 *
 *   - `launch` spawns `cli.bat` directly, which Node 18+ refuses (CVE-2024-27980).
 *   - `connect` calls `checkVersion()`, which reads `Tool.getInfo().SDKVersion`.
 *     This build returns `{ version }`, so `cmpVersion(undefined, ...)` throws.
 *
 * Both are avoidable: drive the CLI ourselves and open the WebSocket with the
 * package's internal `Connection` + `MiniProgram`, which is all the public
 * wrapper does anyway.
 */
function loadAutomator(): AutomatorLike {
  let Connection: { create(endpoint: string): Promise<any> }
  let MiniProgram: new (connection: any) => MiniProgramLike

  try {
    const require = createRequire(import.meta.url)
    Connection = require('miniprogram-automator/out/Connection').default
    MiniProgram = require('miniprogram-automator/out/MiniProgram').default
  } catch (error) {
    throw new AxiError(
      'MISSING_DEPENDENCY',
      `miniprogram-automator is not installed (${messageOf(error)}); run \`npm install\``,
    )
  }

  const connect = async (wsEndpoint: string): Promise<MiniProgramLike> => {
    const connection = await Connection.create(wsEndpoint)
    return new MiniProgram(connection)
  }

  return {
    connect: ({ wsEndpoint }) => connect(wsEndpoint),

    async discover(
      projectPath: string,
    ): Promise<{ mini: MiniProgramLike; port: number } | null> {
      const pages = projectPages(projectPath)
      for (const port of devtoolsListenPorts()) {
        let mini: MiniProgramLike | null = null
        try {
          mini = await withTimeout(
            connect(`ws://127.0.0.1:${port}`),
            2_500,
            'automation connect timed out',
          )
          const page = await withTimeout(
            mini.currentPage(),
            2_500,
            'automation currentPage timed out',
          )
          const route = String(page?.path ?? '').replace(/^\/+/, '')
          if (page && (pages.size === 0 || pages.has(route))) {
            return { mini, port }
          }
        } catch {
          // Not an automation endpoint, or a different project.
        }
        if (mini) {
          try {
            await mini.disconnect()
          } catch {
            // Already gone.
          }
        }
      }
      return null
    },

    async launch(options: LaunchOptions): Promise<MiniProgramLike> {
      const port = options.port ?? 9420
      const endpoint = `ws://127.0.0.1:${port}`
      const timeout = options.timeout ?? 120_000
      const child = spawnCli(options.cliPath, [
        'auto',
        '--project',
        options.projectPath,
        '--auto-port',
        String(port),
        ...(options.trustProject ? ['--trust-project'] : []),
      ])

      const output: string[] = []
      let exitCode: number | null = null
      child.stdout?.on('data', (chunk) => output.push(String(chunk)))
      child.stderr?.on('data', (chunk) => output.push(String(chunk)))
      child.on('exit', (code) => {
        exitCode = code ?? 0
      })

      const deadline = Date.now() + timeout
      let lastError: unknown
      while (Date.now() < deadline) {
        if (exitCode !== null && exitCode !== 0) {
          throw new Error(
            `cli auto exited with code ${exitCode}: ${output.join('').trim()}`,
          )
        }

        let mini: MiniProgramLike | null = null
        try {
          mini = await connect(endpoint)
          // The socket opens before the app service is ready; a page means
          // the project is compiled and the automation bridge is live.
          const page = await mini.currentPage()
          if (page) return mini
          await mini.disconnect()
        } catch (error) {
          lastError = error
          if (mini) {
            try {
              await mini.disconnect()
            } catch {
              // Already closed.
            }
          }
        }

        await new Promise((resolve) => setTimeout(resolve, 500))
      }

      throw new Error(
        `timed out waiting for the automation port ${port}` +
          (lastError ? `: ${messageOf(lastError)}` : '') +
          (output.length ? `\n${output.join('').trim()}` : '') +
          '\nWeChat DevTools may already be running with this project open. ' +
          'Quit DevTools and retry, or run `wx-axi attach --port <port>` ' +
          'if automation is already enabled on another port.',
      )
    },
  }
}

/**
 * Run the DevTools CLI without going through `cli.bat`.
 *
 * `cli.bat` only sets `ELECTRON_RUN_AS_NODE=1` and runs the packaged CLI entry
 * with Electron. Replicating that avoids Node's `.bat` spawn restriction and
 * shell quoting entirely.
 */
function spawnCli(cliPath: string, args: string[]): ChildProcess {
  const dir = path.dirname(cliPath)
  const exe = path.join(dir, '微信开发者工具.exe')
  const entry = path.join(
    dir,
    'resources',
    'app.asar.unpacked',
    'js',
    'common',
    'cli',
    'index.js',
  )

  if (/\.(bat|cmd)$/i.test(cliPath) && fs.existsSync(exe) && fs.existsSync(entry)) {
    const bootstrap =
      "const e=process.argv[1],a=process.argv.slice(2).filter(function(x){return x!=='--electron'});" +
      "process.env.cwd=process.cwd();" +
      "process.argv=[process.execPath,'--ms-enable-electron-run-as-node',e,'--electron'].concat(a);" +
      'require(e)'
    return spawn(exe, ['-e', bootstrap, entry, ...args], {
      cwd: dir,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
  }

  return spawn(cliPath, args, {
    cwd: dir,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })
}

/* ------------------------------------------------------------------ *
 * Helpers
 * ------------------------------------------------------------------ */

function normalizeTag(tag: string): string {
  return tag.startsWith('wx-') ? tag.slice(3) : tag
}

function roleFor(tag: string, className: string): string {
  if (tag === 'button' || tag.endsWith('-button')) return 'button'
  if (tag === 'input' || tag === 'textarea' || tag === 'editor' || tag.endsWith('-input')) {
    return 'textbox'
  }
  switch (tag) {
    case 'switch':
      return 'switch'
    case 'checkbox':
    case 'checkbox-group':
      return 'checkbox'
    case 'radio':
    case 'radio-group':
      return 'radio'
    case 'slider':
      return 'slider'
    case 'picker':
    case 'picker-view':
      return 'picker'
    case 'navigator':
      return 'link'
    case 'image':
    case 'cover-image':
      return 'image'
    case 'video':
      return 'video'
    case 'text':
    case 'rich-text':
      return 'text'
    case 'label':
      return 'label'
    default:
      break
  }
  if (/(^|[-_])(item|card|cell|row)([-_]|$)/i.test(className)) return 'listitem'
  return 'container'
}

function isInteractive(role: string): boolean {
  return (
    role === 'button' ||
    role === 'textbox' ||
    role === 'switch' ||
    role === 'checkbox' ||
    role === 'radio' ||
    role === 'slider' ||
    role === 'picker' ||
    role === 'link'
  )
}

function filterContainers(nodes: NodeInfo[]): NodeInfo[] {
  return nodes.filter((node, index) => {
    if (node.role !== 'container') return true
    if (!node.label) return false
    return !nodes.some((other, otherIndex) => {
      if (otherIndex === index || !other.label) return false
      if (other.role === 'container') return false
      return other.label === node.label || node.label.includes(other.label)
    })
  })
}

function dedupeElements(elements: ElementLike[]): ElementLike[] {
  const seen = new Set<ElementLike>()
  const result: ElementLike[] = []
  for (const element of elements) {
    if (!seen.has(element)) {
      seen.add(element)
      result.push(element)
    }
  }
  return result
}

function clean(text: string): string {
  return String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim()
}

function displayRef(ref: string): string {
  return ref.startsWith('@') ? ref : `@${ref}`
}

function truncateText(text: string, limit: number): string {
  return text.length <= limit ? text : `${text.slice(0, limit)}…`
}

function formatArgs(args: unknown): string {
  const list = Array.isArray(args) ? args : args === undefined ? [] : [args]
  return list
    .map((value) => {
      if (typeof value === 'string') return value
      if (value instanceof Error) return `${value.message}\n${value.stack ?? ''}`
      try {
        const text = JSON.stringify(value)
        return typeof text === 'string' ? text : String(value)
      } catch {
        return String(value)
      }
    })
    .join(' ')
}

function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message
  if (error && typeof error === 'object') {
    const record = error as Record<string, unknown>
    const text = record.errMsg ?? record.message ?? record.error ?? record.code
    if (typeof text === 'string' && text) return text
    try {
      return JSON.stringify(error)
    } catch {
      return String(error)
    }
  }
  return String(error)
}

/** Pages declared in the project's app.json, normalized without a leading slash. */
function projectPages(projectPath: string): Set<string> {
  try {
    const appJson = JSON.parse(
      fs.readFileSync(path.join(projectPath, 'app.json'), 'utf8'),
    ) as {
      pages?: unknown
      subPackages?: unknown
      subpackages?: unknown
    }
    const pages = new Set<string>()
    const add = (page: unknown): void => {
      pages.add(String(page).replace(/^\/+/, ''))
    }

    if (Array.isArray(appJson.pages)) appJson.pages.forEach(add)

    // Sub-package pages are not in `pages`; the IDE can be parked on one
    // (for example after the agent taps into it), and discovery must still
    // recognise that automation endpoint as this project.
    const subPackages = Array.isArray(appJson.subPackages)
      ? appJson.subPackages
      : Array.isArray(appJson.subpackages)
        ? appJson.subpackages
        : []
    for (const subPackage of subPackages) {
      const root =
        typeof (subPackage as { root?: unknown })?.root === 'string'
          ? String((subPackage as { root: string }).root).replace(/^\/+|\/+$/g, '')
          : ''
      const subPages = Array.isArray((subPackage as { pages?: unknown }).pages)
        ? ((subPackage as { pages: unknown[] }).pages)
        : []
      for (const page of subPages) add(root ? `${root}/${String(page)}` : page)
    }

    return pages
  } catch {
    return new Set()
  }
}

/**
 * TCP ports opened by WeChat DevTools processes. The automation server runs
 * inside an Electron utility process, so it shares the executable name with
 * the IDE main process.
 */
function devtoolsListenPorts(): number[] {
  if (process.platform !== 'win32') return []

  const pids = new Set<number>()
  try {
    const tasks = execFileSync(
      'tasklist',
      ['/FI', 'IMAGENAME eq 微信开发者工具.exe', '/FO', 'CSV', '/NH'],
      { encoding: 'utf8', windowsHide: true, timeout: 10_000 },
    )
    for (const line of tasks.split(/\r?\n/)) {
      const match = line.match(/^"[^"]*","(\d+)"/)
      if (match) pids.add(Number(match[1]))
    }
  } catch {
    return []
  }
  if (pids.size === 0) return []

  const ports = new Set<number>()
  try {
    const table = execFileSync('netstat', ['-ano', '-p', 'tcp'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 10_000,
    })
    for (const line of table.split(/\r?\n/)) {
      const match = line
        .trim()
        .match(/^TCP\s+\S+:(\d+)\s+\S+\s+LISTENING\s+(\d+)$/)
      if (match && pids.has(Number(match[2]))) ports.add(Number(match[1]))
    }
  } catch {
    return []
  }
  return [...ports]
}

/**
 * Merge the app-layer `wx.request` records with Electron CDP records.
 * The same request can appear in both; keep one, preferring CDP because
 * it carries the real wire timing and response body.
 */
function mergeNetwork(app: NetworkRecord[], cdp: NetworkRecord[]): NetworkRecord[] {
  const merged: NetworkRecord[] = []

  for (const record of [...app, ...cdp]) {
    const index = merged.findIndex(
      (kept) =>
        kept.method === record.method &&
        kept.url === record.url &&
        kept.status === record.status &&
        (record.at === undefined ||
          kept.at === undefined ||
          Math.abs(kept.at - record.at) < 1_500),
    )

    if (index === -1) {
      merged.push(record)
    } else if (record.source === 'cdp' && merged[index].source === 'app') {
      merged[index] = record
    }
  }

  return merged.sort((a, b) => (a.at ?? 0) - (b.at ?? 0))
}

async function safe<T>(run: () => Promise<T>, fallback: T): Promise<T> {
  try {
    return await run()
  } catch {
    return fallback
  }
}

async function mapLimit<T, R>(
  items: T[],
  limit: number,
  run: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length)
  let next = 0

  async function worker(): Promise<void> {
    while (next < items.length) {
      const index = next
      next += 1
      results[index] = await run(items[index], index)
    }
  }

  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
  return results
}

function isPageUnresponsive(error: unknown): boolean {
  return error instanceof AxiError && error.code === 'PAGE_UNRESPONSIVE'
}

function isTruthyEnv(name: string): boolean {
  const value = process.env[name]?.toLowerCase()
  return Boolean(value) && value !== '0' && value !== 'false'
}

function splashPattern(): RegExp {
  const raw = process.env.WX_AXI_SPLASH_PATTERN
  if (!raw) return DEFAULT_SPLASH_PATTERN
  try {
    return new RegExp(raw, 'i')
  } catch {
    return DEFAULT_SPLASH_PATTERN
  }
}

function splashWaitPolls(): number {
  const configured = Number(process.env.WX_AXI_SPLASH_WAIT_MS)
  if (!Number.isFinite(configured) || configured <= 0) return PAGE_SETTLE_MAX_POLLS
  return Math.max(PAGE_SETTLE_POLLS, Math.ceil(configured / 250))
}

function queryTimeoutMs(): number {
  const configured = Number(process.env.WX_AXI_QUERY_TIMEOUT_MS)
  return Number.isFinite(configured) && configured >= 1 ? configured : DEFAULT_QUERY_TIMEOUT_MS
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address ? address.port : 9420
      server.close(() => resolve(port))
    })
  })
}

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new AxiError('TIMEOUT', message)), ms)
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error) => {
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}
