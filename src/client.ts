import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { AxiError } from './errors.js'

export interface BridgeInfo {
  pid: number
  port: number
  driver: string
  startedAt: number
}

export function homeDir(): string {
  return process.env.WX_AXI_HOME ?? path.join(os.homedir(), '.wechat-devtools-axi')
}

export function bridgePort(): number {
  return Number(process.env.WX_AXI_PORT ?? 9421)
}

function stateFile(): string {
  return path.join(homeDir(), 'bridge.json')
}

function errorFile(): string {
  return path.join(homeDir(), 'bridge-error.json')
}

export function readBridge(): BridgeInfo | null {
  try {
    return JSON.parse(fs.readFileSync(stateFile(), 'utf8')) as BridgeInfo
  } catch {
    return null
  }
}

export async function health(info: BridgeInfo | null = readBridge()): Promise<any | null> {
  if (!info) return null
  try {
    const response = await fetch(`http://127.0.0.1:${info.port}/health`, {
      signal: AbortSignal.timeout(600),
    })
    if (!response.ok) return null
    const body = (await response.json()) as any
    return body.ok ? body : null
  } catch {
    return null
  }
}

export async function ensureBridge(): Promise<BridgeInfo> {
  const existing = readBridge()
  if (existing && (await health(existing))) return existing

  try {
    fs.unlinkSync(stateFile())
  } catch {
    // No stale state file.
  }
  try {
    fs.unlinkSync(errorFile())
  } catch {
    // No stale error file.
  }

  const entry = resolveBridgeEntry()
  const child = spawn(entry.command, entry.args, {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env: {
      ...process.env,
      WX_AXI_HOME: homeDir(),
      WX_AXI_PORT: String(bridgePort()),
    },
  })
  child.unref()

  const deadline = Date.now() + 10_000
  while (Date.now() < deadline) {
    const info = readBridge()
    if (info && (await health(info))) return info
    await new Promise((resolve) => setTimeout(resolve, 100))
  }

  let detail = ''
  try {
    const failure = JSON.parse(fs.readFileSync(errorFile(), 'utf8')) as { message?: string }
    if (failure.message) detail = `: ${failure.message}`
  } catch {
    // No error file.
  }

  throw new AxiError(
    'BRIDGE_TIMEOUT',
    `bridge did not start on port ${bridgePort()} within 10s${detail}`,
  )
}

export async function rpc<T = unknown>(
  cmd: string,
  args: Record<string, unknown> = {},
  timeoutMs = 20_000,
): Promise<T> {
  const info = await ensureBridge()
  const response = await fetch(`http://127.0.0.1:${info.port}/rpc`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ cmd, args }),
    signal: AbortSignal.timeout(timeoutMs),
  })

  const body = (await response.json()) as any
  if (!body.ok) {
    throw new AxiError(body.error?.code ?? 'RPC_ERROR', body.error?.message ?? 'bridge error')
  }
  return body.result as T
}

export async function stopBridge(): Promise<boolean> {
  const info = readBridge()
  if (!info) return false

  try {
    await fetch(`http://127.0.0.1:${info.port}/shutdown`, {
      method: 'POST',
      signal: AbortSignal.timeout(1500),
    })
  } catch {
    // The bridge may already be gone.
  }

  try {
    fs.unlinkSync(stateFile())
  } catch {
    // Nothing to clean up.
  }
  return true
}

function resolveBridgeEntry(): { command: string; args: string[] } {
  const js = fileURLToPath(new URL('../bin/wx-axi-bridge.js', import.meta.url))
  if (fs.existsSync(js)) return { command: process.execPath, args: [js] }

  const ts = fileURLToPath(new URL('../bin/wx-axi-bridge.ts', import.meta.url))
  const tsx = fileURLToPath(new URL('../../node_modules/tsx/dist/cli.mjs', import.meta.url))
  if (fs.existsSync(ts) && fs.existsSync(tsx)) {
    return { command: process.execPath, args: [tsx, ts] }
  }

  throw new AxiError('NO_BRIDGE', 'bridge entry not found; run `npm run build`')
}
