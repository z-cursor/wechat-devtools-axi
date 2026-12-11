import type { CdpStatus, NetworkRecord } from '../types.js'

/**
 * Network capture over the automator CDP bridge.
 *
 * `miniprogram-automator` exposes the DevTools page CDP channel
 * (`App.CDPEnable` / `App.CDPCommand`): `mini.CDP()` enables it, streams
 * `App.CDPEvent` frames, and forwards commands. That is the same data Electron
 * CDP would give, but it needs no `--remote-debugging-port` and therefore no
 * IDE restart, which matters because current DevTools builds refuse a direct
 * launch with that flag.
 *
 * `Network.getResponseBody` is the only source of response bodies: the
 * app-layer `wx.request` wrapper records status and timing but cannot read
 * the body.
 */

const MAX_NETWORK = 400
const MAX_BODY = 8192
const CAPTURED_TYPES = new Set(['XHR', 'Fetch', 'Document'])

export interface AutomatorCdpLike {
  enable(): Promise<unknown>
  sendCommand(domain: string, method: string, params?: unknown): Promise<unknown>
  onEvent(listener: (domain: string, event: string, params: any) => void): void
}

export interface CdpHostLike {
  CDP?: () => AutomatorCdpLike
}

export class AutomatorCdp {
  private cdp: AutomatorCdpLike | null = null
  private ready = false
  private errorValue: string | undefined
  private readonly records = new Map<string, NetworkRecord>()
  private readonly pendingBodies = new Set<Promise<void>>()

  async start(mini: CdpHostLike): Promise<void> {
    if (typeof mini.CDP !== 'function') {
      this.errorValue = 'this miniprogram-automator build has no CDP bridge'
      return
    }

    try {
      const cdp = mini.CDP()
      cdp.onEvent((domain, event, params) => {
        if (domain === 'Network') this.onNetworkEvent(cdp, event, params)
      })
      // Enabling the bridge turns the Network domain on; per-domain
      // `Network.enable` is not a separate command on this transport.
      await cdp.enable()
      this.cdp = cdp
      this.ready = true
      this.errorValue = undefined
    } catch (error) {
      this.errorValue = error instanceof Error ? error.message : String(error)
    }
  }

  stop(): void {
    this.ready = false
    this.cdp = null
    this.records.clear()
    this.pendingBodies.clear()
  }

  /** Give in-flight `getResponseBody` calls a moment to land. */
  async drain(ms = 400): Promise<void> {
    const deadline = Date.now() + ms
    while (this.pendingBodies.size > 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
  }

  network(): NetworkRecord[] {
    return [...this.records.values()].sort((a, b) => (a.at ?? 0) - (b.at ?? 0))
  }

  status(): CdpStatus {
    return {
      // Port 0 marks the automator bridge; the CLI renders it as `automator`.
      port: 0,
      available: this.ready,
      targets: this.ready ? 1 : 0,
      attached: this.ready ? ['automator'] : [],
      launched: false,
      error: this.errorValue,
    }
  }

  private onNetworkEvent(
    cdp: AutomatorCdpLike,
    event: string,
    params: any,
  ): void {
    const id = params?.requestId ? String(params.requestId) : ''
    if (!id) return

    if (event === 'requestWillBeSent') {
      const type = String(params.type ?? '')
      if (!CAPTURED_TYPES.has(type)) return
      const request = params.request ?? {}
      const record: NetworkRecord = {
        id,
        method: String(request.method ?? 'GET'),
        url: String(request.url ?? ''),
        status: 0,
        ms: 0,
        at: toEpochMs(params.timestamp),
        source: 'cdp',
      }
      this.records.set(id, record)
      this.trim()
      return
    }

    const record = this.records.get(id)
    if (!record) return

    if (event === 'responseReceived') {
      record.status = Number(params.response?.status ?? record.status)
      return
    }

    if (event === 'loadingFinished') {
      const finishedAt = toEpochMs(params.timestamp)
      if (finishedAt !== undefined && record.at !== undefined) {
        record.ms = Math.max(0, finishedAt - record.at)
      }
      void this.fetchBody(cdp, id)
    }
  }

  private async fetchBody(cdp: AutomatorCdpLike, id: string): Promise<void> {
    const task = (async () => {
      try {
        const result = (await cdp.sendCommand('Network', 'getResponseBody', {
          requestId: id,
        })) as { body?: unknown; base64Encoded?: unknown } | undefined
        const record = this.records.get(id)
        if (!record || !result) return

        let body = String(result.body ?? '')
        if (result.base64Encoded === true) {
          try {
            body = Buffer.from(body, 'base64').toString('utf8')
          } catch {
            // Keep the base64 text when it cannot be decoded.
          }
        }
        record.body = body.slice(0, MAX_BODY)
      } catch {
        // The body can be gone once the page navigates; status/timing remain.
      }
    })()

    this.pendingBodies.add(task)
    try {
      await task
    } finally {
      this.pendingBodies.delete(task)
    }
  }

  private trim(): void {
    while (this.records.size > MAX_NETWORK) {
      const oldest = this.records.keys().next().value
      if (oldest === undefined) return
      this.records.delete(oldest)
    }
  }
}

/** CDP timestamps are seconds since the epoch; tolerate millisecond builds. */
function toEpochMs(value: unknown): number | undefined {
  const timestamp = Number(value)
  if (!Number.isFinite(timestamp) || timestamp <= 0) return undefined
  return timestamp > 1e12 ? Math.round(timestamp) : Math.round(timestamp * 1000)
}
