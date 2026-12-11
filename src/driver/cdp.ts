import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import path from 'node:path'
import WebSocket from 'ws'
import type { CdpStatus, ConsoleRecord, NetworkRecord } from '../types.js'

/* ------------------------------------------------------------------ *
 * Electron CDP capture.
 *
 * WeChat DevTools is an Electron app. When it is launched with
 * `--remote-debugging-port=<n>`, /json/list exposes the main renderer and
 * the simulator webviews. We attach to each page/webview target and turn
 * on Network, Runtime and Log.
 *
 * Two facts shape this module:
 *   1. DevTools only opens the port at startup, so an already-running IDE
 *      without the flag must be restarted (`restart: true`).
 *   2. Port 9222 is commonly taken by Chrome. The requested port is used
 *      when it speaks CDP; otherwise the next free port is picked.
 * ------------------------------------------------------------------ */

const DEFAULT_PORT = 9222
const MAX_BODY = 8_192
const MAX_CONSOLE_TEXT = 2_000
const POLL_MS = 1_500
const TEXT_MIME = /json|text|xml|javascript|html|x-www-form-urlencoded/i

export interface CdpOptions {
  port?: number
  cliPath?: string
  exePath?: string
  /** Quit and relaunch DevTools when it is running without the CDP port. */
  restart?: boolean
  /** Spawn DevTools when nothing is listening. Default true. */
  launch?: boolean
  sleep?: (ms: number) => Promise<void>
  onConsole?: (level: ConsoleRecord['level'], text: string, at: number) => void
  onNetwork?: (record: NetworkRecord) => void
}

interface PendingRequest {
  id: string
  targetId: string
  method: string
  url: string
  status: number
  mime: string
  t0: number
}

interface TargetInfo {
  id: string
  type: string
  title: string
  url: string
  webSocketDebuggerUrl?: string
}

export class CdpCapture {
  private readonly options: CdpOptions
  private readonly sleep: (ms: number) => Promise<void>
  private readonly sessions = new Map<string, CdpSession>()
  private readonly requests = new Map<string, PendingRequest>()
  private timer: ReturnType<typeof setInterval> | null = null
  private scanning = false
  private nextId = 1
  private portValue = DEFAULT_PORT
  private launched = false
  private cdpReady = false
  private errorValue: string | undefined

  constructor(options: CdpOptions = {}) {
    this.options = options
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)))
  }

  get port(): number {
    return this.portValue
  }

  status(): CdpStatus {
    return {
      port: this.portValue,
      available: this.cdpReady,
      targets: this.sessions.size,
      attached: [...this.sessions.keys()],
      launched: this.launched,
      error: this.errorValue,
    }
  }

  async start(): Promise<CdpStatus> {
    const requested = this.options.port ?? envPort() ?? DEFAULT_PORT
    this.portValue = await choosePort(requested)
    this.errorValue = undefined
    this.cdpReady = false

    if (!(await isCdp(this.portValue))) {
      const exe = this.resolveExe()
      const running = await isIdeRunning()

      if (running && !this.options.restart) {
        // DevTools opens the CDP port only at startup. An IDE that is
        // already running without the flag cannot be upgraded in place.
        this.errorValue =
          `WeChat DevTools is already running without --remote-debugging-port=${this.portValue}. ` +
          'Restart it with `wx-axi open ... --cdp-restart` to enable CDP capture.'
      } else if (exe && this.options.launch !== false) {
        if (running) await this.quitIde()
        const idePort = await spawnIde(exe, this.portValue)
        this.launched = true
        await this.waitForCdp(25_000)
        if (idePort) await waitForPort(idePort, 10_000)
      }
    }

    if (!(await isCdp(this.portValue))) {
      this.errorValue =
        this.errorValue ??
        'Electron CDP is not available. Restart WeChat DevTools with ' +
          `--remote-debugging-port=${this.portValue} (or run \`wx-axi open ... --cdp-restart\`).`
      return this.status()
    }

    this.cdpReady = true
    this.errorValue = undefined
    await this.scan()
    this.timer = setInterval(() => {
      void this.scan()
    }, POLL_MS)
    if (typeof this.timer.unref === 'function') this.timer.unref()
    return this.status()
  }

  /** Attach to targets that appeared after the project opened. */
  async refresh(): Promise<void> {
    if (!this.cdpReady) return
    await this.scan()
  }

  async stop(): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
    for (const session of this.sessions.values()) session.close()
    this.sessions.clear()
    this.requests.clear()
  }

  /** Give in-flight responses a moment to finish before `network` reads. */
  async drain(ms = 400): Promise<void> {
    const deadline = Date.now() + ms
    while (this.requests.size > 0 && Date.now() < deadline) {
      await this.sleep(50)
    }
  }

  /* ------------------------------ targets --------------------------- */

  private async scan(): Promise<void> {
    if (this.scanning) return
    this.scanning = true
    try {
      const targets = await listTargets(this.portValue)
      for (const target of targets) {
        if (!target.webSocketDebuggerUrl || this.sessions.has(target.id)) continue
        if (!isMiniProgramTarget(target)) continue
        try {
          await this.attach(target)
        } catch {
          // A target can disappear between /json/list and the socket open.
        }
      }
    } catch {
      // The IDE may be shutting down; keep the poll alive.
    } finally {
      this.scanning = false
    }
  }

  private async attach(target: TargetInfo): Promise<void> {
    const session = new CdpSession(target.webSocketDebuggerUrl!, {
      onEvent: (method, params) => this.onEvent(target, method, params),
      onClose: () => this.sessions.delete(target.id),
    })
    await session.ready()
    this.sessions.set(target.id, session)

    await session
      .send('Network.enable', {
        maxTotalBufferSize: 10_000_000,
        maxResourceBufferSize: 5_000_000,
        maxPostDataSize: 64_000,
      })
      .catch(() => undefined)
    await session.send('Runtime.enable').catch(() => undefined)
    await session.send('Log.enable').catch(() => undefined)
  }

  /* ------------------------------ events ---------------------------- */

  private onEvent(target: TargetInfo, method: string, params: any): void {
    switch (method) {
      case 'Network.requestWillBeSent':
        this.onRequest(target, params)
        break
      case 'Network.responseReceived':
        this.onResponse(params)
        break
      case 'Network.loadingFinished':
        void this.finish(params?.requestId)
        break
      case 'Network.loadingFailed':
        this.onFailed(params)
        break
      case 'Runtime.consoleAPICalled':
        this.onConsoleApi(params)
        break
      case 'Runtime.exceptionThrown':
        this.onException(params)
        break
      case 'Log.entryAdded':
        this.onLogEntry(params)
        break
      default:
        break
    }
  }

  private onRequest(target: TargetInfo, params: any): void {
    const requestId = String(params?.requestId ?? '')
    const request = params?.request ?? {}
    const url = String(request.url ?? '')
    if (!requestId || !url) return
    if (!shouldCapture(String(params?.type ?? ''), url)) return

    this.requests.set(requestId, {
      id: `c${this.nextId++}`,
      targetId: target.id,
      method: String(request.method ?? 'GET').toUpperCase(),
      url,
      status: 0,
      mime: '',
      t0: Date.now(),
    })
  }

  private onResponse(params: any): void {
    const request = this.requests.get(String(params?.requestId ?? ''))
    if (!request) return
    const response = params?.response ?? {}
    request.status = Number(response.status ?? 0)
    request.mime = String(response.mimeType ?? '')
  }

  private onFailed(params: any): void {
    const requestId = String(params?.requestId ?? '')
    const request = this.requests.get(requestId)
    if (!request) return
    this.requests.delete(requestId)
    this.emitNetwork(request, Date.now() - request.t0, undefined)
  }

  private async finish(requestId: string | undefined): Promise<void> {
    if (!requestId) return
    const request = this.requests.get(requestId)
    if (!request) return
    this.requests.delete(requestId)

    let body: string | undefined
    if (request.status >= 200 && request.status < 400) {
      if (!request.mime || TEXT_MIME.test(request.mime)) {
        const session = this.sessions.get(request.targetId)
        if (session) {
          try {
            const result = await session.send('Network.getResponseBody', { requestId })
            if (result && typeof result.body === 'string') {
              body = result.base64Encoded
                ? Buffer.from(result.body, 'base64').toString('utf8')
                : result.body
            }
          } catch {
            // Redirects and evicted buffers have no body.
          }
        }
      }
    }

    this.emitNetwork(request, Date.now() - request.t0, body)
  }

  private emitNetwork(request: PendingRequest, ms: number, body: string | undefined): void {
    this.options.onNetwork?.({
      id: request.id,
      method: request.method,
      url: request.url,
      status: request.status,
      ms: Math.max(0, ms),
      body: body ? truncate(body, MAX_BODY) : undefined,
      at: request.t0,
      source: 'cdp',
    })
  }

  private onConsoleApi(params: any): void {
    const type = String(params?.type ?? 'log')
    const level: ConsoleRecord['level'] =
      type === 'error' || type === 'assert'
        ? 'error'
        : type === 'warning'
          ? 'warn'
          : type === 'info' || type === 'debug'
            ? 'info'
            : 'log'
    // The app service already forwards `console.*` through the automator.
    // CDP adds renderer-only errors, so ignore plain log/info here.
    if (level === 'log' || level === 'info') return
    const text = formatConsoleArgs(params?.args)
    if (text) this.pushConsole(level, text)
  }

  private onException(params: any): void {
    const details = params?.exceptionDetails ?? {}
    const exception = details.exception ?? {}
    const text =
      String(exception.description ?? details.text ?? exception.value ?? '') ||
      'uncaught exception'
    const frames = details.stackTrace?.callFrames
    const stack = Array.isArray(frames)
      ? frames
          .slice(0, 10)
          .map((frame: any) => `    at ${frame.functionName || '<anonymous>'} (${frame.url}:${frame.lineNumber + 1}:${frame.columnNumber + 1})`)
          .join('\n')
      : ''
    this.pushConsole('error', stack ? `${text}\n${stack}` : text)
  }

  private onLogEntry(params: any): void {
    const entry = params?.entry ?? {}
    if (String(entry.level ?? 'info') !== 'error') return
    const suffix = entry.url ? ` (${entry.url})` : ''
    const text = `${String(entry.text ?? '')}${suffix}`.trim()
    if (text) this.pushConsole('error', text)
  }

  private pushConsole(level: ConsoleRecord['level'], text: string): void {
    this.options.onConsole?.(level, truncate(text, MAX_CONSOLE_TEXT), Date.now())
  }

  /* ------------------------------ launch ---------------------------- */

  private async waitForCdp(ms: number): Promise<void> {
    const deadline = Date.now() + ms
    while (Date.now() < deadline) {
      if (await isCdp(this.portValue)) return
      await this.sleep(300)
    }
  }

  private resolveExe(): string | null {
    const cliDir = this.options.cliPath ? path.dirname(this.options.cliPath) : ''
    const localAppData = process.env.LOCALAPPDATA ?? ''
    const candidates = [
      process.env.WX_AXI_IDE,
      this.options.exePath,
      cliDir ? path.join(cliDir, '微信开发者工具.exe') : '',
      cliDir ? path.join(cliDir, 'wechatdevtools.exe') : '',
      'D:\\微信web开发者工具\\微信开发者工具.exe',
      'C:\\Program Files (x86)\\Tencent\\微信web开发者工具\\微信开发者工具.exe',
      'C:\\Program Files\\Tencent\\微信web开发者工具\\微信开发者工具.exe',
      localAppData ? path.join(localAppData, '微信开发者工具', '微信开发者工具.exe') : '',
    ].filter((candidate): candidate is string => Boolean(candidate))

    for (const candidate of candidates) {
      if (fs.existsSync(candidate)) return candidate
    }
    return null
  }

  private async quitIde(): Promise<void> {
    await quitDevTools(this.options.cliPath)
  }
}

/**
 * Quit WeChat DevTools and wait for its service port to close.
 *
 * `quit` is asynchronous, so a relaunch issued too early is swallowed by the
 * IDE's single-instance lock; the port wait (and the Windows taskkill fallback
 * when it never closes) is what makes a restart reliable.
 */
export async function quitDevTools(cliPath: string | undefined): Promise<void> {
  if (cliPath) {
    try {
      spawnSync('cmd.exe', ['/c', cliPath, 'quit'], {
        stdio: 'ignore',
        windowsHide: true,
        timeout: 15_000,
      })
    } catch {
      // Fall through to the process-level close below.
    }
  }

  const root = findUserDataRoot()
  const idePort = root ? readPortFile(path.join(root, 'Default', '.ide')) : null
  if (!idePort) return

  // `quit` is asynchronous. Wait for the service port to close before
  // launching the replacement, or the single-instance lock will swallow it.
  if (await waitForPortClosed(idePort, 6_000)) return

  if (process.platform === 'win32') {
    const pid = pidListeningOn(idePort)
    if (pid) {
      try {
        spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
          stdio: 'ignore',
          windowsHide: true,
          timeout: 10_000,
        })
      } catch {
        // The relaunch reports if the port stays closed.
      }
    }
    await waitForPortClosed(idePort, 6_000)
  }
}

/* ------------------------------------------------------------------ *
 * CDP websocket session
 * ------------------------------------------------------------------ */

interface SessionHandlers {
  onEvent: (method: string, params: any) => void
  onClose: () => void
}

class CdpSession {
  private readonly socket: WebSocket
  private readonly opened: Promise<void>
  private readonly pending = new Map<
    number,
    { resolve: (value: any) => void; reject: (error: Error) => void }
  >()
  private nextId = 1
  private closed = false

  constructor(url: string, private readonly handlers: SessionHandlers) {
    this.socket = new WebSocket(url, {
      perMessageDeflate: false,
      maxPayload: 64 * 1024 * 1024,
    })
    this.opened = new Promise((resolve, reject) => {
      this.socket.once('open', () => resolve())
      this.socket.once('error', (error) => reject(error))
    })
    this.socket.on('message', (data) => this.onMessage(data))
    this.socket.on('close', () => {
      this.closed = true
      this.rejectAll(new Error('CDP socket closed'))
      this.handlers.onClose()
    })
    this.socket.on('error', () => {
      // The close handler rejects outstanding commands.
    })
  }

  async ready(): Promise<void> {
    await this.opened
  }

  send(method: string, params: Record<string, unknown> = {}): Promise<any> {
    if (this.closed || this.socket.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error('CDP socket is closed'))
    }
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.socket.send(JSON.stringify({ id, method, params }), (error) => {
        if (error) {
          this.pending.delete(id)
          reject(error)
        }
      })
    })
  }

  close(): void {
    this.closed = true
    try {
      this.socket.close()
    } catch {
      // Already closed.
    }
  }

  private onMessage(data: WebSocket.RawData): void {
    let message: any
    try {
      message = JSON.parse(rawToString(data))
    } catch {
      return
    }

    if (typeof message.id === 'number') {
      const pending = this.pending.get(message.id)
      if (!pending) return
      this.pending.delete(message.id)
      if (message.error) {
        pending.reject(new Error(String(message.error.message ?? 'CDP command failed')))
      } else {
        pending.resolve(message.result)
      }
      return
    }

    if (typeof message.method === 'string') {
      this.handlers.onEvent(message.method, message.params ?? {})
    }
  }

  private rejectAll(error: Error): void {
    for (const pending of this.pending.values()) pending.reject(error)
    this.pending.clear()
  }
}

/* ------------------------------------------------------------------ *
 * Helpers
 * ------------------------------------------------------------------ */

function envPort(): number | null {
  const raw = process.env.WX_AXI_CDP_PORT
  if (!raw) return null
  const value = Number(raw)
  return Number.isInteger(value) && value > 0 ? value : null
}

async function choosePort(preferred: number): Promise<number> {
  if (await isCdp(preferred)) return preferred
  // A DevTools instance may already be listening on a later port (9223 is
  // common when Chrome owns 9222). Prefer a port that actually speaks
  // DevTools CDP over the first merely-free one.
  for (let port = preferred + 1; port < preferred + 20; port += 1) {
    if (await isCdp(port)) return port
  }
  if (!(await isListening(preferred))) return preferred
  for (let port = preferred + 1; port < preferred + 20; port += 1) {
    if (!(await isListening(port))) return port
  }
  return preferred
}

function isCdp(port: number): Promise<boolean> {
  return getJson(port, '/json/version', 900).then(
    (version) => {
      if (!version || !(version['Protocol-Version'] || version.webSocketDebuggerUrl)) {
        return false
      }
      // Chrome also speaks CDP. Only accept an Electron/DevTools endpoint
      // when the server reports a User-Agent, so 9222 (Chrome) is skipped.
      const userAgent = String(version['User-Agent'] ?? '')
      return userAgent ? /微信开发者工具|wechatdevtools|Electron/i.test(userAgent) : true
    },
    () => false,
  )
}

function isListening(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port })
    let settled = false
    const done = (value: boolean): void => {
      if (settled) return
      settled = true
      socket.destroy()
      resolve(value)
    }
    socket.setTimeout(400)
    socket.once('connect', () => done(true))
    socket.once('timeout', () => done(false))
    socket.once('error', () => done(false))
  })
}

function listTargets(port: number): Promise<TargetInfo[]> {
  return getJson(port, '/json/list', 1_500).then(
    (list) => (Array.isArray(list) ? (list as TargetInfo[]) : []),
    () => [],
  )
}

function getJson(port: number, pathname: string, timeoutMs: number): Promise<any> {
  return new Promise((resolve, reject) => {
    const request = http.get(
      { host: '127.0.0.1', port, path: pathname, timeout: timeoutMs },
      (response) => {
        const chunks: Buffer[] = []
        response.on('data', (chunk) => chunks.push(Buffer.from(chunk)))
        response.on('end', () => {
          if (response.statusCode !== 200) {
            reject(new Error(`HTTP ${response.statusCode}`))
            return
          }
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
          } catch (error) {
            reject(error)
          }
        })
      },
    )
    request.on('timeout', () => request.destroy(new Error('timeout')))
    request.on('error', reject)
  })
}

/**
 * Launch DevTools with the same CLI plumbing `cli auto` expects, plus CDP.
 * `cli auto` finds the IDE through the `.ide` port file, so the IDE must be
 * started with `--cli --enable-service-port --ide-http-port`; a bare
 * `--remote-debugging-port` launch would leave the CLI unable to drive it.
 */
async function spawnIde(exe: string, port: number): Promise<number | null> {
  const root = findUserDataRoot()
  const defaultDir = root ? path.join(root, 'Default') : null
  const recordedIdePort = defaultDir ? readPortFile(path.join(defaultDir, '.ide')) : null
  const idePort = recordedIdePort ?? (await freePort())
  const cliPort = (defaultDir ? readPortFile(path.join(defaultDir, '.cli')) : null) ?? 3799

  const args = ['.', '--cli', '--remote-port', String(cliPort), '--enable-service-port']
  if (root) {
    const extension = path.join(root, 'WeappPlugin')
    if (fs.existsSync(extension)) args.push(`-load-extension=${extension}`)
    args.push(`--user-data-dir=${root}`)
  }
  args.push('--ide-http-port', String(idePort), `--remote-debugging-port=${port}`)

  try {
    const child = spawn(exe, args, {
      cwd: path.dirname(exe),
      detached: true,
      stdio: 'ignore',
      windowsHide: false,
    })
    child.unref()
    return idePort
  } catch {
    // start() reports the missing endpoint.
    return null
  }
}

function findUserDataRoot(): string | null {
  const localAppData = process.env.LOCALAPPDATA
  if (!localAppData) return null
  const base = path.join(localAppData, '微信开发者工具', 'User Data')
  try {
    for (const entry of fs.readdirSync(base, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const dir = path.join(base, entry.name)
      if (fs.existsSync(path.join(dir, 'Default'))) return dir
    }
  } catch {
    // Not installed or no profile yet.
  }
  return null
}

function readPortFile(file: string): number | null {
  try {
    const value = parseInt(fs.readFileSync(file, 'utf8'), 10)
    return Number.isInteger(value) && value > 0 ? value : null
  } catch {
    return null
  }
}

async function isIdeRunning(): Promise<boolean> {
  const root = findUserDataRoot()
  const port = root ? readPortFile(path.join(root, 'Default', '.ide')) : null
  return port ? isListening(port) : false
}

async function waitForPort(port: number, ms: number): Promise<void> {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (await isListening(port)) return
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
}

async function waitForPortClosed(port: number, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (!(await isListening(port))) return true
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
  return !(await isListening(port))
}

function pidListeningOn(port: number): number | null {
  try {
    const result = spawnSync('netstat', ['-ano', '-p', 'tcp'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 5_000,
    })
    for (const line of String(result.stdout ?? '').split(/\r?\n/)) {
      const match = line
        .trim()
        .match(/^TCP\s+\S+:(\d+)\s+\S+\s+LISTENING\s+(\d+)$/i)
      if (match && Number(match[1]) === port) return Number(match[2])
    }
  } catch {
    // No netstat, no precise kill; the caller reports the failed restart.
  }
  return null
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

/**
 * The DevTools window, the simulator page frame and the app service are the
 * only targets worth attaching to. The IDE's own renderer and the bundled
 * devtools frontend produce a torrent of unrelated console output.
 */
function isMiniProgramTarget(target: TargetInfo): boolean {
  if (!target.type || !target.webSocketDebuggerUrl) return false
  if (target.url.startsWith('devtools://')) return false
  if (target.url.startsWith('chrome-extension://')) return false
  if (target.type === 'worker') return true
  if (/\/__pageframe__\//.test(target.url)) return true
  if (/\/appservice\//.test(target.url)) return true
  if (target.title === '小程序逻辑层') return true
  if (/^Webview:\s*pages\//.test(target.title)) return true
  return false
}

function shouldCapture(resourceType: string, url: string): boolean {
  if (resourceType === 'XHR' || resourceType === 'Fetch' || resourceType === 'Document') return true
  if (!/^https?:/i.test(url)) return false
  return !/\.(png|jpe?g|gif|webp|svg|ico|woff2?|ttf|otf|eot|css|js|map|mp4|mp3|wav)(\?|#|$)/i.test(
    url,
  )
}

function formatConsoleArgs(args: unknown): string {
  if (!Array.isArray(args)) return ''
  return args
    .map((arg: any) => {
      if (!arg) return ''
      if (typeof arg.value === 'string') return arg.value
      if (arg.value !== undefined) {
        try {
          return JSON.stringify(arg.value)
        } catch {
          return String(arg.value)
        }
      }
      if (arg.unserializableValue !== undefined) return String(arg.unserializableValue)
      if (arg.description !== undefined) return String(arg.description)
      return String(arg.type ?? '')
    })
    .filter((part) => part !== '')
    .join(' ')
}

function rawToString(data: WebSocket.RawData): string {
  if (typeof data === 'string') return data
  if (Buffer.isBuffer(data)) return data.toString('utf8')
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8')
  return Buffer.from(data as ArrayBuffer).toString('utf8')
}

function truncate(text: string, limit: number): string {
  return text.length > limit ? `${text.slice(0, limit)}…` : text
}
