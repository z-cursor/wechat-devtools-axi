export interface PageInfo {
  path: string
  title: string
}

export interface NodeInfo {
  id: string
  role: string
  label: string
  depth: number
  value?: string
}

export interface Snapshot {
  page: PageInfo
  nodes: NodeInfo[]
  gen: number
}

export interface ConsoleRecord {
  level: 'error' | 'warn' | 'info' | 'log'
  text: string
  /** Epoch ms, when the source provides it. Used to merge app and CDP records. */
  at?: number
  source?: 'app' | 'cdp'
}

export interface NetworkRecord {
  id: string
  method: string
  url: string
  status: number
  ms: number
  body?: string
  /** Epoch ms, when the source provides it. Used to merge app and CDP records. */
  at?: number
  source?: 'app' | 'cdp'
}

export interface CdpStatus {
  port: number
  available: boolean
  targets: number
  attached: string[]
  launched: boolean
  error?: string
}

export interface OpenResult {
  project: string
  page: PageInfo
  snapshot: Snapshot
  compileMs: number
  reused: boolean
  cdp?: CdpStatus
  /** Set when a wedged DevTools page channel forced a restart-and-retry. */
  recovered?: string
}

export interface SessionStatus {
  driver: 'mock' | 'automator'
  project: string | null
  page: PageInfo | null
  automatorPort: number
  generation: number
  compiles: number
  startedAt: number
  cdp?: CdpStatus
}
