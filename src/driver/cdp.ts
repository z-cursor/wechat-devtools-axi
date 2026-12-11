import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'

/**
 * Quit WeChat DevTools and wait for its service port to close.
 *
 * `quit` is asynchronous, so a relaunch issued too early is swallowed by the
 * IDE's single-instance lock; the port wait (and the Windows taskkill fallback
 * when it never closes) is what makes the restart used by the page-channel
 * recovery reliable.
 *
 * Network capture no longer uses Electron CDP: current DevTools builds refuse
 * to start with `--remote-debugging-port`, so bodies come from the automator
 * CDP bridge (`src/driver/automator-cdp.ts`) instead.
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
