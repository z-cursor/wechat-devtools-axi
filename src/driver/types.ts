import type {
  ConsoleRecord,
  NetworkRecord,
  OpenResult,
  PageInfo,
  SessionStatus,
  Snapshot,
} from '../types.js'

export interface OpenOptions {
  port?: number
  reuse?: boolean
  /** Electron CDP capture. Omitted = enabled for the real driver. */
  cdp?: boolean
  cdpPort?: number
  /** Quit and relaunch DevTools if it is running without the CDP port. */
  cdpRestart?: boolean
}

export interface NetworkQuery {
  grep?: string
  body?: boolean
}

export interface AssertResult {
  text: string
  count: number
  ok: boolean
  matches: string[]
}

export interface ShotResult {
  path: string
  bytes: number
}

export interface ActionResult {
  action: string
  page: PageInfo
  snapshot: Snapshot
  note?: string
}

export interface CompileResult {
  ok: boolean
  ms: number
  page: PageInfo
  note?: string
}

export interface Driver {
  open(project: string, options?: OpenOptions): Promise<OpenResult>
  attach(options?: OpenOptions): Promise<OpenResult>
  compile(): Promise<CompileResult>
  snapshot(): Promise<Snapshot>
  tap(ref: string): Promise<ActionResult>
  fill(ref: string, text: string, submit?: boolean): Promise<ActionResult>
  back(): Promise<ActionResult>
  pages(): Promise<Array<PageInfo & { active: boolean }>>
  console(errorsOnly?: boolean): Promise<ConsoleRecord[]>
  network(query?: NetworkQuery): Promise<NetworkRecord[]>
  assertText(text: string): Promise<AssertResult>
  shot(path?: string): Promise<ShotResult>
  status(): SessionStatus
  close(): Promise<void>
}
