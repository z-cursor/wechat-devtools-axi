import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { createDriver, driverKind } from './driver/index.js'
import type { Driver } from './driver/types.js'
import { AxiError } from './errors.js'

const port = Number(process.env.WX_AXI_PORT ?? 9421)
const home = process.env.WX_AXI_HOME ?? path.join(os.homedir(), '.wechat-devtools-axi')
const stateFile = path.join(home, 'bridge.json')
const errorFile = path.join(home, 'bridge-error.json')
const startedAt = Date.now()

let driver: Driver
try {
  driver = await createDriver()
} catch (error) {
  const message = error instanceof Error ? error.message : String(error)
  fs.mkdirSync(home, { recursive: true })
  fs.writeFileSync(errorFile, JSON.stringify({ message, at: Date.now() }, null, 2))
  process.stderr.write(`wx-axi bridge failed: ${message}\n`)
  process.exit(1)
}

const handlers: Record<string, (args: any) => Promise<unknown>> = {
  open: (args) => driver.open(String(args.project), args),
  attach: (args) => driver.attach(args),
  compile: () => driver.compile(),
  snapshot: () => driver.snapshot(),
  tap: (args) => driver.tap(String(args.ref)),
  fill: (args) => driver.fill(String(args.ref), String(args.text), Boolean(args.submit)),
  back: () => driver.back(),
  pages: () => driver.pages(),
  console: (args) => driver.console(Boolean(args.errorsOnly)),
  network: (args) => driver.network(args),
  assert: (args) => driver.assertText(String(args.text)),
  shot: (args) => driver.shot(args.path ? String(args.path) : undefined),
  status: async () => driver.status(),
}

async function readJson(request: http.IncomingMessage): Promise<any> {
  const chunks: Buffer[] = []
  for await (const chunk of request) chunks.push(Buffer.from(chunk))
  const raw = Buffer.concat(chunks).toString('utf8')
  return raw ? JSON.parse(raw) : {}
}

function send(response: http.ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { 'content-type': 'application/json' })
  response.end(JSON.stringify(body))
}

const server = http.createServer(async (request, response) => {
  try {
    const url = new URL(request.url ?? '/', `http://127.0.0.1:${port}`)

    if (request.method === 'GET' && url.pathname === '/health') {
      send(response, 200, {
        ok: true,
        pid: process.pid,
        port,
        uptimeMs: Date.now() - startedAt,
        status: driver.status(),
      })
      return
    }

    if (request.method === 'POST' && url.pathname === '/rpc') {
      const body = await readJson(request)
      const handler = handlers[String(body.cmd)]
      if (!handler) {
        throw new AxiError('BAD_COMMAND', `unknown bridge command "${body.cmd}"`)
      }
      const result = await handler(body.args ?? {})
      send(response, 200, { ok: true, result })
      return
    }

    if (request.method === 'POST' && url.pathname === '/shutdown') {
      send(response, 200, { ok: true })
      setTimeout(() => {
        void shutdown()
      }, 50)
      return
    }

    send(response, 404, { ok: false, error: { code: 'NOT_FOUND', message: 'not found' } })
  } catch (error) {
    const failure =
      error instanceof AxiError
        ? error
        : new AxiError('INTERNAL', error instanceof Error ? error.message : String(error))
    send(response, 200, { ok: false, error: { code: failure.code, message: failure.message } })
  }
})

server.listen(port, '127.0.0.1', () => {
  fs.mkdirSync(home, { recursive: true })
  fs.writeFileSync(
    stateFile,
    JSON.stringify(
      {
        pid: process.pid,
        port,
        driver: driverKind(),
        startedAt,
      },
      null,
      2,
    ),
  )
  process.stdout.write(`wx-axi bridge ${process.pid} on 127.0.0.1:${port}\n`)
})

async function shutdown(): Promise<void> {
  try {
    await driver.close()
  } catch {
    // Best effort: never block shutdown on a dead automation socket.
  }
  try {
    fs.unlinkSync(stateFile)
  } catch {
    // Already removed.
  }
  process.exit(0)
}

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    void shutdown()
  })
}
