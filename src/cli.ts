import { health, readBridge, rpc, stopBridge } from './client.js'
import type { ActionResult, AssertResult, CompileResult, ShotResult } from './driver/types.js'
import { AxiError } from './errors.js'
import { renderSnapshot } from './snapshot.js'
import { suggest } from './suggestions.js'
import { help, inlineObject, list, q, table } from './toon.js'
import type {
  CdpStatus,
  ConsoleRecord,
  NetworkRecord,
  OpenResult,
  PageInfo,
  SessionStatus,
  Snapshot,
} from './types.js'

const DESCRIPTION = 'AXI for WeChat Mini Program DevTools'
const VERSION = '0.1.0'

interface Parsed {
  command: string
  positionals: string[]
  flags: Record<string, string | boolean>
}

const ALLOWED: Record<string, string[]> = {
  '': [],
  open: ['port', 'mock', 'reuse', 'cdp-port', 'cdp-restart', 'no-cdp'],
  attach: ['port', 'cdp-port', 'cdp-restart', 'no-cdp'],
  snapshot: ['full'],
  tap: [],
  fill: ['submit'],
  back: [],
  pages: [],
  console: ['errors'],
  network: ['grep', 'body', 'full'],
  assert: ['min'],
  compile: [],
  shot: [],
  status: [],
  start: ['mock'],
  stop: [],
  setup: [],
  eval: [],
  preview: ['yes'],
}

const HELP: Record<string, string[]> = {
  '': [
    `Usage: wx-axi <command> [args] [flags]`,
    `description: ${DESCRIPTION}`,
    `version: ${VERSION}`,
    'commands[16]:',
    '  open <project>        open or attach a project, compile, snapshot',
    '  attach                attach to the current session',
    '  snapshot [--full]     capture the page with refs',
    '  tap <@ref>            tap an element',
    '  fill <@ref> <text>    fill an input (--submit)',
    '  assert <text>         assert text is present (--min <n>)',
    '  console [--errors]    read console records',
    '  network [--grep <s>]  read network records (--body)',
    '  compile               compile the project',
    '  pages                 list pages',
    '  back                  go back',
    '  shot [path]           screenshot the simulator',
    '  status                inspect the session',
    '  start | stop          manage the bridge process',
    '  setup hooks           print agent integration guidance',
    '  preview --yes         preview QR (not implemented in the skeleton)',
    'help[2]:',
    '  Run `wx-axi <command> --help` for command details',
    '  Run `wx-axi open <project> --mock` to try the mock driver',
  ],
  open: [
    'Usage: wx-axi open <project> [--port 9420] [--mock] [--reuse]',
    '       wx-axi open <project> [--no-cdp]',
    'Opens a Mini Program project with WeChat DevTools, compiles it, then snapshots the first page.',
    'Set WX_AXI_CLI if cli.bat / cli is not in a standard location. --mock uses the in-memory driver.',
    'Network bodies come from the automator CDP bridge and need no IDE restart.',
    '--cdp-port/--cdp-restart are accepted for compatibility but have no effect; --no-cdp disables capture.',
  ],
  attach: [
    'Usage: wx-axi attach [--port 9420] [--no-cdp]',
    'Attaches to the current session without recompiling.',
  ],
  snapshot: ['Usage: wx-axi snapshot [--full]', 'Captures the current page and tags interactive nodes with @gN:rN refs.'],
  tap: ['Usage: wx-axi tap <@ref>', 'Taps an element from the latest snapshot. Stale refs fail with STALE_REF.'],
  fill: ['Usage: wx-axi fill <@ref> <text> [--submit]', 'Fills a textbox. --submit taps the submit button and returns a new snapshot.'],
  back: ['Usage: wx-axi back', 'Navigates back to the previous page.'],
  pages: ['Usage: wx-axi pages', 'Lists pages in the current stack.'],
  console: ['Usage: wx-axi console [--errors]', 'Reads console records. --errors returns only errors.'],
  network: ['Usage: wx-axi network [--grep <text>] [--body]', 'Reads network records. --body prints captured response bodies.'],
  assert: ['Usage: wx-axi assert <text> [--min <n>]', 'Asserts that text is present on the current page.'],
  compile: ['Usage: wx-axi compile', 'Compiles the project and invalidates old refs.'],
  shot: ['Usage: wx-axi shot [path]', 'Captures a simulator screenshot to a file.'],
  status: ['Usage: wx-axi status', 'Prints the current session state.'],
  start: ['Usage: wx-axi start [--mock]', 'Starts the bridge without opening a project.'],
  stop: ['Usage: wx-axi stop', 'Stops the bridge process.'],
  setup: ['Usage: wx-axi setup hooks', 'Prints agent integration guidance (hook writer lands next).'],
  eval: ['Usage: wx-axi eval <expression>', 'Not implemented in the skeleton.'],
  preview: ['Usage: wx-axi preview --yes', 'Preview QR via the official wechatide MCP (not implemented in the skeleton).'],
}

function parse(argv: string[]): Parsed {
  const positionals: string[] = []
  const flags: Record<string, string | boolean> = {}

  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]
    if (argument.startsWith('--')) {
      const equals = argument.indexOf('=')
      if (equals !== -1) {
        flags[argument.slice(2, equals)] = argument.slice(equals + 1)
        continue
      }
      const key = argument.slice(2)
      const next = argv[index + 1]
      if (next !== undefined && !next.startsWith('-')) {
        flags[key] = next
        index += 1
      } else {
        flags[key] = true
      }
    } else {
      positionals.push(argument)
    }
  }

  return { command: positionals.shift() ?? '', positionals, flags }
}

function validate(command: string, flags: Record<string, string | boolean>): void {
  const allowed = ALLOWED[command]
  if (!allowed) {
    throw new AxiError('BAD_COMMAND', `unknown command "${command}"; run \`wx-axi --help\``, 2)
  }
  for (const key of Object.keys(flags)) {
    if (key === 'help') continue
    if (!allowed.includes(key)) {
      throw new AxiError('BAD_FLAG', `unknown flag --${key} for \`wx-axi ${command}\``, 2)
    }
  }
}

function emit(lines: string[]): void {
  process.stdout.write(`${lines.join('\n')}\n`)
}

function pageLine(page: PageInfo): string {
  return `page: ${inlineObject(page)}`
}

function cdpLine(cdp: CdpStatus | undefined): string {
  if (!cdp) return 'cdp: off'
  if (cdp.port === 0) {
    return cdp.available ? 'cdp: on (automator bridge)' : 'cdp: unavailable (automator bridge)'
  }
  if (!cdp.available) return `cdp: unavailable (:${cdp.port})`
  return `cdp: :${cdp.port} (${cdp.targets} target${cdp.targets === 1 ? '' : 's'})`
}

function cdpNote(cdp: CdpStatus | undefined): string[] {
  return cdp && !cdp.available && cdp.error ? [`note: ${q(cdp.error)}`] : []
}

function snapshotBlock(snapshot: Snapshot, full: boolean): string[] {
  const lines = ['snapshot:', ...renderSnapshot(snapshot, full).split('\n')]
  if (snapshot.nodes.length === 0) {
    lines.push(
      'note: no WXML elements on this page (canvas/webview); use `wx-axi shot <path>` or console/network for evidence',
    )
  }
  return lines
}

function fail(error: unknown): void {
  const failure =
    error instanceof AxiError
      ? error
      : new AxiError('INTERNAL', error instanceof Error ? error.message : String(error))

  const lines = [`error: {code: ${q(failure.code)}, message: ${q(failure.message)}}`]
  if (failure.code === 'STALE_REF') lines.push(...help(['Run `wx-axi snapshot` to refresh refs']))
  if (failure.code === 'NO_SESSION') lines.push(...help(['Run `wx-axi open <project>` first']))
  if (failure.code === 'PAGE_UNRESPONSIVE') {
    lines.push(...help(['Reopen WeChat DevTools and the project, then rerun the command']))
  }
  if (failure.code === 'ACTION_LOST') {
    lines.push(...help(['Run `wx-axi snapshot` to refresh refs, then retry the action']))
  }
  if (failure.code === 'NO_HISTORY') {
    lines.push(
      ...help([
        'Run `wx-axi pages` to inspect the page stack',
        'Run `wx-axi snapshot` to work on the current page',
      ]),
    )
  }
  if (failure.code === 'DEVTOOLS_NOT_FOUND') {
    lines.push(
      ...help([
        'Install WeChat DevTools, or set WX_AXI_CLI to cli.bat (Windows) / cli (macOS)',
        'Run `wx-axi open <project> --mock` to try the command surface without the IDE',
      ]),
    )
  }
  if (failure.code === 'LAUNCH_FAILED') {
    lines.push(
      ...help([
        'Open the project once in WeChat DevTools to confirm it compiles and is logged in',
        'Then rerun `wx-axi open <project>`',
      ]),
    )
  }
  if (failure.code === 'NETWORK_UNAVAILABLE') {
    lines.push(...help(['Run `wx-axi console --errors` to inspect runtime errors instead']))
  }
  if (failure.code === 'NOT_IMPLEMENTED') {
    lines.push(...help(['Run with `--mock` to try the command surface without the IDE']))
  }
  emit(lines)
  process.exitCode = failure.exitCode
}

export async function main(): Promise<void> {
  try {
    const { command, positionals, flags } = parse(process.argv.slice(2))

    if (flags.help === true) {
      emit(HELP[command] ?? HELP[''])
      return
    }
    if (command === 'help') {
      emit(HELP[positionals[0] ?? ''] ?? HELP[''])
      return
    }

    validate(command, flags)

    switch (command) {
      case '':
        return await home()
      case 'open':
        return await cmdOpen(positionals, flags)
      case 'attach':
        return await cmdAttach(flags)
      case 'snapshot':
        return await cmdSnapshot(flags)
      case 'tap':
        return await cmdTap(positionals)
      case 'fill':
        return await cmdFill(positionals, flags)
      case 'back':
        return await cmdBack()
      case 'pages':
        return await cmdPages()
      case 'console':
        return await cmdConsole(flags)
      case 'network':
        return await cmdNetwork(flags)
      case 'assert':
        return await cmdAssert(positionals, flags)
      case 'compile':
        return await cmdCompile()
      case 'shot':
        return await cmdShot(positionals)
      case 'status':
        return await cmdStatus()
      case 'start':
        return await cmdStart(flags)
      case 'stop':
        return await cmdStop()
      case 'setup':
        return await cmdSetup(positionals)
      case 'eval':
        throw new AxiError('NOT_IMPLEMENTED', 'eval is not implemented in the skeleton; add page.callMethod support in the driver')
      case 'preview':
        throw new AxiError(
          'NOT_IMPLEMENTED',
          'preview/upload is intentionally not implemented in the skeleton; wire the official wechatide MCP in src/driver/automator.ts first',
        )
      default:
        throw new AxiError('BAD_COMMAND', `unknown command "${command}"`, 2)
    }
  } catch (error) {
    fail(error)
  }
}

async function home(): Promise<void> {
  const bin = process.argv[1] ?? 'wx-axi'
  const lines = [`bin: ${q(bin)}`, `description: ${q(DESCRIPTION)}`, `version: ${VERSION}`]

  const info = readBridge()
  const live = info ? await health(info) : null
  if (!live) {
    lines.push('session: not started')
    lines.push(
      ...help([
        'Run `wx-axi open <project>` to open a Mini Program project',
        'Run `wx-axi start` to start the bridge without a project',
        'Run `wx-axi --help` for all commands',
      ]),
    )
    emit(lines)
    return
  }

  const status = await rpc<SessionStatus>('status')
  const errors = await rpc<ConsoleRecord[]>('console', { errorsOnly: true })

  lines.push(`session: ${status.driver}`)
  lines.push(`project: ${status.project ? q(status.project) : '(none)'}`)
  lines.push(`page: ${status.page ? inlineObject(status.page) : '(none)'}`)
  lines.push(`automator: :${status.automatorPort} (${status.driver})`)
  lines.push(cdpLine(status.cdp))
  lines.push(`generation: ${status.generation}`)
  lines.push(`compile: ${status.compiles}`)
  lines.push(`console: ${errors.length} error${errors.length === 1 ? '' : 's'}`)
  lines.push(
    ...help([
      status.page
        ? 'Run `wx-axi snapshot` to see the current page with refs'
        : 'Run `wx-axi open <project>` to open a project',
      'Run `wx-axi console --errors` to inspect runtime errors',
      'Run `wx-axi network --grep "<text>" --body` to inspect requests',
      'Run `wx-axi status` to inspect the session',
    ]),
  )
  emit(lines)
}

async function cmdOpen(
  positionals: string[],
  flags: Record<string, string | boolean>,
): Promise<void> {
  const project = positionals.join(' ')
  if (!project) {
    throw new AxiError('MISSING_ARG', 'usage: wx-axi open <project> [--port 9420] [--mock]', 2)
  }
  if (flags.mock === true) process.env.WX_AXI_DRIVER = 'mock'
  await ensureDriver(process.env.WX_AXI_DRIVER ?? 'automator')

  const result = await rpc<OpenResult>(
    'open',
    {
      project,
      port: typeof flags.port === 'string' ? Number(flags.port) : undefined,
      reuse: flags.reuse === true,
      cdp: flags['no-cdp'] === true ? false : undefined,
      cdpPort: typeof flags['cdp-port'] === 'string' ? Number(flags['cdp-port']) : undefined,
      cdpRestart: flags['cdp-restart'] === true,
    },
    240_000,
  )

  emit([
    `project: ${q(result.project)}`,
    pageLine(result.page),
    `compile: ok (${result.compileMs}ms)${result.reused ? ' reused' : ''}`,
    cdpLine(result.cdp),
    ...cdpNote(result.cdp),
    ...(result.recovered ? [`note: ${q(result.recovered)}`] : []),
    ...snapshotBlock(result.snapshot, false),
    ...help(suggest(result.snapshot, 'open')),
  ])
}

async function cmdAttach(flags: Record<string, string | boolean>): Promise<void> {
  const result = await rpc<OpenResult>(
    'attach',
    {
      port: typeof flags.port === 'string' ? Number(flags.port) : undefined,
      cdp: flags['no-cdp'] === true ? false : undefined,
      cdpPort: typeof flags['cdp-port'] === 'string' ? Number(flags['cdp-port']) : undefined,
      cdpRestart: flags['cdp-restart'] === true,
    },
    90_000,
  )
  emit([
    `project: ${q(result.project)}`,
    pageLine(result.page),
    cdpLine(result.cdp),
    ...cdpNote(result.cdp),
    ...snapshotBlock(result.snapshot, false),
    ...help(suggest(result.snapshot, 'attach')),
  ])
}

async function cmdSnapshot(flags: Record<string, string | boolean>): Promise<void> {
  const snapshot = await rpc<Snapshot>('snapshot', {}, 60_000)
  emit([
    pageLine(snapshot.page),
    ...snapshotBlock(snapshot, flags.full === true),
    ...help(suggest(snapshot, 'snapshot')),
  ])
}

async function cmdTap(positionals: string[]): Promise<void> {
  const ref = positionals[0]
  if (!ref) throw new AxiError('MISSING_ARG', 'usage: wx-axi tap <@ref>', 2)

  const result = await rpc<ActionResult>('tap', { ref }, 60_000)
  emit([
    `action: ${q(result.action)}`,
    pageLine(result.page),
    ...(result.note ? [`note: ${q(result.note)}`] : []),
    ...snapshotBlock(result.snapshot, false),
    ...help(suggest(result.snapshot, 'tap')),
  ])
}

async function cmdFill(
  positionals: string[],
  flags: Record<string, string | boolean>,
): Promise<void> {
  const ref = positionals[0]
  const text = positionals.slice(1).join(' ')
  if (!ref || text === '') {
    throw new AxiError('MISSING_ARG', 'usage: wx-axi fill <@ref> <text> [--submit]', 2)
  }

  const result = await rpc<ActionResult>(
    'fill',
    {
      ref,
      text,
      submit: flags.submit === true,
    },
    60_000,
  )
  emit([
    `action: ${q(result.action)}`,
    pageLine(result.page),
    ...(result.note ? [`note: ${q(result.note)}`] : []),
    ...snapshotBlock(result.snapshot, false),
    ...help(suggest(result.snapshot, flags.submit === true ? 'tap' : 'fill')),
  ])
}

async function cmdBack(): Promise<void> {
  const result = await rpc<ActionResult>('back', {}, 60_000)
  emit([
    `action: ${q(result.action)}`,
    pageLine(result.page),
    ...snapshotBlock(result.snapshot, false),
    ...help(suggest(result.snapshot, 'back')),
  ])
}

async function cmdPages(): Promise<void> {
  const pages = await rpc<Array<PageInfo & { active: boolean }>>('pages')
  emit([
    ...table(
      'pages',
      ['path', 'title', 'active'],
      pages.map((page) => [page.path, page.title, page.active]),
    ),
    ...help(['Run `wx-axi snapshot` to inspect the active page']),
  ])
}

async function cmdConsole(flags: Record<string, string | boolean>): Promise<void> {
  const errorsOnly = flags.errors === true
  const records = await rpc<ConsoleRecord[]>('console', { errorsOnly })
  const errors = records.filter((record) => record.level === 'error').length
  const count = errorsOnly
    ? `count: ${errors} error${errors === 1 ? '' : 's'}`
    : `count: ${records.length} record${records.length === 1 ? '' : 's'}`

  emit([
    count,
    ...table(
      'console',
      ['level', 'text'],
      records.map((record) => [record.level, record.text]),
    ),
    ...help(['Run `wx-axi network --grep "<text>" --body` to inspect the matching request']),
  ])
}

async function cmdNetwork(flags: Record<string, string | boolean>): Promise<void> {
  const records = await rpc<NetworkRecord[]>('network', {
    grep: typeof flags.grep === 'string' ? flags.grep : undefined,
  })

  const lines = [
    `count: ${records.length} request${records.length === 1 ? '' : 's'}`,
    ...table(
      'network',
      ['id', 'method', 'url', 'status', 'ms'],
      records.map((record) => [record.id, record.method, record.url, record.status, record.ms]),
    ),
  ]

  if (flags.body === true) {
    const withBody = records.filter((record) => record.body)
    if (withBody.length === 0) {
      lines.push('body: 0 results')
    } else {
      for (const record of withBody) {
        lines.push(`body[${record.id}]:`, ...record.body!.split('\n').map((line) => `  ${line}`))
      }
    }
  }

  lines.push(...help(['Run `wx-axi console --errors` to correlate runtime errors']))
  emit(lines)
}

async function cmdAssert(
  positionals: string[],
  flags: Record<string, string | boolean>,
): Promise<void> {
  const text = positionals.join(' ')
  if (!text) throw new AxiError('MISSING_ARG', 'usage: wx-axi assert <text> [--min <n>]', 2)

  const result = await rpc<AssertResult>('assert', { text }, 60_000)
  const minimum = typeof flags.min === 'string' ? Number(flags.min) : 1
  const ok = result.count >= minimum

  emit([
    `assert: ${ok ? 'ok' : 'failed'}`,
    `text: ${q(text)}`,
    `count: ${result.count}`,
  ])

  if (!ok) {
    process.exitCode = 1
    emit(help(['Run `wx-axi snapshot` to inspect the current page']))
  }
}

async function cmdCompile(): Promise<void> {
  const result = await rpc<CompileResult>('compile', {}, 60_000)
  emit([
    `compile: ${result.ok ? 'ok' : 'failed'} (${result.ms}ms)`,
    ...(result.note ? [`note: ${q(result.note)}`] : []),
    pageLine(result.page),
    ...help(['Run `wx-axi snapshot` to refresh refs after compile']),
  ])
}

async function cmdShot(positionals: string[]): Promise<void> {
  const target = positionals.join(' ') || undefined
  const result = await rpc<ShotResult>('shot', { path: target })
  emit([
    `screenshot: ${inlineObject({ path: result.path, bytes: result.bytes })}`,
    ...help(['Run `wx-axi snapshot` to inspect the page as text']),
  ])
}

async function cmdStatus(): Promise<void> {
  const status = await rpc<SessionStatus>('status')
  emit([
    `session: ${status.driver}`,
    `project: ${status.project ? q(status.project) : '(none)'}`,
    `page: ${status.page ? inlineObject(status.page) : '(none)'}`,
    `automator: :${status.automatorPort} (${status.driver})`,
    cdpLine(status.cdp),
    `generation: ${status.generation}`,
    `compile: ${status.compiles}`,
    `uptime: ${Math.round((Date.now() - status.startedAt) / 1000)}s`,
  ])
}

async function cmdStart(flags: Record<string, string | boolean>): Promise<void> {
  if (flags.mock === true) process.env.WX_AXI_DRIVER = 'mock'
  await ensureDriver(process.env.WX_AXI_DRIVER ?? 'automator')
  const { ensureBridge } = await import('./client.js')
  const info = await ensureBridge()
  emit([
    'bridge: started',
    `pid: ${info.pid}`,
    `port: ${info.port}`,
    `driver: ${info.driver}`,
  ])
}

async function cmdStop(): Promise<void> {
  const stopped = await stopBridge()
  emit([`bridge: ${stopped ? 'stopped' : 'not running'}`])
}

async function ensureDriver(kind: string): Promise<void> {
  const info = readBridge()
  if (info && info.driver !== kind) {
    // The bridge binds its driver at spawn time; restart it for a driver switch.
    await stopBridge()
  }
}

async function cmdSetup(positionals: string[]): Promise<void> {
  const target = positionals[0] ?? 'hooks'
  if (target !== 'hooks') {
    throw new AxiError('BAD_ARG', `unknown setup target "${target}"; use hooks`, 2)
  }
  emit([
    'hooks: not installed (skeleton)',
    ...list('targets', ['claude-code', 'codex', 'opencode']),
    ...help([
      'Add `wx-axi` usage to your AGENTS.md or CLAUDE.md until the hook writer lands',
      'Run `wx-axi --help` for the command surface',
    ]),
  ])
}
