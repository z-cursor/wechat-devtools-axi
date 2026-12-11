import fs from 'node:fs'
import path from 'node:path'
import { AxiError } from '../errors.js'
import { checkRef } from '../refs.js'
import type {
  ConsoleRecord,
  NetworkRecord,
  NodeInfo,
  OpenResult,
  PageInfo,
  SessionStatus,
  Snapshot,
} from '../types.js'
import type {
  ActionResult,
  AssertResult,
  CompileResult,
  Driver,
  NetworkQuery,
  OpenOptions,
  ShotResult,
} from './types.js'

type PageKey = 'index' | 'search' | 'detail'

const PAGES: Record<PageKey, PageInfo> = {
  index: { path: 'pages/index/index', title: '首页' },
  search: { path: 'pages/search/index', title: '搜索结果' },
  detail: { path: 'pages/detail/index', title: '商品详情' },
}

const PRODUCTS = ['沙发 ¥1999', '茶几 ¥899', '台灯 ¥129', '沙发垫 ¥59']

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)

export class MockDriver implements Driver {
  private project: string | null = null
  private pageKey: PageKey = 'index'
  private query = ''
  private selected = ''
  private gen = 0
  private compiles = 0
  private startedAt = Date.now()
  private stack: PageKey[] = []
  private consoleRecords: ConsoleRecord[] = []
  private networkRecords: NetworkRecord[] = []

  async open(project: string, _options: OpenOptions = {}): Promise<OpenResult> {
    this.project = project
    this.pageKey = 'index'
    this.query = ''
    this.selected = ''
    this.stack = []
    this.gen = 0
    this.compiles += 1
    this.startedAt = Date.now()
    this.consoleRecords = [
      { level: 'info', text: 'onLoad pages/index/index' },
      { level: 'error', text: 'request:fail url not in domain list' },
    ]
    this.networkRecords = [
      { id: 'n1', method: 'GET', url: '/api/search?q=', status: 200, ms: 42 },
      { id: 'n2', method: 'GET', url: 'https://cdn.example.com/p/1.png', status: 200, ms: 18 },
      {
        id: 'n3',
        method: 'POST',
        url: '/api/cart',
        status: 500,
        ms: 120,
        body: '{"code":500,"msg":"internal error"}',
      },
    ]

    const snapshot = await this.snapshot()
    return { project, page: snapshot.page, snapshot, compileMs: 312, reused: false }
  }

  async attach(_options: OpenOptions = {}): Promise<OpenResult> {
    if (!this.project) {
      throw new AxiError('NO_SESSION', 'no project is open; run `wx-axi open <project>` first')
    }
    const snapshot = await this.snapshot()
    return { project: this.project, page: snapshot.page, snapshot, compileMs: 0, reused: true }
  }

  async compile(): Promise<CompileResult> {
    if (!this.project) {
      throw new AxiError('NO_SESSION', 'no project is open; run `wx-axi open <project>` first')
    }
    this.compiles += 1
    this.gen += 1
    this.consoleRecords.push({ level: 'info', text: 'compile ok' })
    return { ok: true, ms: 412, page: PAGES[this.pageKey] }
  }

  async snapshot(): Promise<Snapshot> {
    if (!this.project) {
      throw new AxiError('NO_SESSION', 'no project is open; run `wx-axi open <project>` first')
    }
    this.gen += 1
    return { page: PAGES[this.pageKey], nodes: this.nodes(), gen: this.gen }
  }

  async tap(ref: string): Promise<ActionResult> {
    const id = checkRef(ref, this.gen)
    const display = ref.startsWith('@') ? ref : `@${ref}`
    const { note } = await this.act(id)
    const snapshot = await this.snapshot()
    return { action: `tap ${display}`, page: snapshot.page, snapshot, note }
  }

  async fill(ref: string, text: string, submit = false): Promise<ActionResult> {
    const id = checkRef(ref, this.gen)
    if (id !== 'r1') {
      throw new AxiError('NO_SUCH_REF', `ref @${ref} is not a textbox on ${this.pageKey}`)
    }

    const display = ref.startsWith('@') ? ref : `@${ref}`
    this.query = text
    let note: string | undefined
    if (submit) {
      note = (await this.act('r2')).note
    }

    const snapshot = await this.snapshot()
    return { action: `fill ${display}${submit ? ' --submit' : ''}`, page: snapshot.page, snapshot, note }
  }

  async back(): Promise<ActionResult> {
    this.pop()
    const snapshot = await this.snapshot()
    return { action: 'back', page: snapshot.page, snapshot }
  }

  async pages(): Promise<Array<PageInfo & { active: boolean }>> {
    return [{ ...PAGES[this.pageKey], active: true }]
  }

  async console(errorsOnly = false): Promise<ConsoleRecord[]> {
    return errorsOnly
      ? this.consoleRecords.filter((record) => record.level === 'error')
      : [...this.consoleRecords]
  }

  async network(query: NetworkQuery = {}): Promise<NetworkRecord[]> {
    const grep = query.grep?.toLowerCase()
    return this.networkRecords.filter(
      (record) =>
        !grep ||
        record.url.toLowerCase().includes(grep) ||
        record.method.toLowerCase().includes(grep),
    )
  }

  async assertText(text: string): Promise<AssertResult> {
    const matches = this.nodes()
      .filter((node) => node.label.includes(text) || (node.value ?? '').includes(text))
      .map((node) => node.label)
    return { text, count: matches.length, ok: matches.length > 0, matches }
  }

  async shot(filePath?: string): Promise<ShotResult> {
    const target = filePath ?? path.join(process.cwd(), '.wx-axi', `shot-${Date.now()}.png`)
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, PNG_1X1)
    return { path: target, bytes: PNG_1X1.length }
  }

  status(): SessionStatus {
    return {
      driver: 'mock',
      project: this.project,
      page: this.project ? PAGES[this.pageKey] : null,
      automatorPort: 9420,
      generation: this.gen,
      compiles: this.compiles,
      startedAt: this.startedAt,
    }
  }

  async close(): Promise<void> {
    // Nothing to release in the mock driver.
  }

  private nodes(): NodeInfo[] {
    if (this.pageKey === 'detail') {
      return [
        { id: 'r6', role: 'button', label: '返回', depth: 1 },
        { id: 'r7', role: 'text', label: `商品 ID: ${this.selected}`, depth: 1 },
        { id: 'r8', role: 'button', label: '加入购物车', depth: 1 },
      ]
    }

    if (this.pageKey === 'search') {
      return [
        { id: 'r1', role: 'textbox', label: '搜索', value: this.query, depth: 1 },
        { id: 'r2', role: 'button', label: '搜索', depth: 1 },
        ...this.results().map((label, index) => ({
          id: `r${3 + index}`,
          role: 'listitem',
          label,
          depth: 1,
        })),
        { id: 'r6', role: 'button', label: '返回', depth: 1 },
      ]
    }

    return [
      { id: 'r1', role: 'textbox', label: '搜索', value: this.query, depth: 1 },
      { id: 'r2', role: 'button', label: '搜索', depth: 1 },
      { id: 'r3', role: 'listitem', label: PRODUCTS[0], depth: 1 },
      { id: 'r4', role: 'listitem', label: PRODUCTS[1], depth: 1 },
      { id: 'r5', role: 'listitem', label: PRODUCTS[2], depth: 1 },
    ]
  }

  private results(): string[] {
    if (!this.query) return PRODUCTS.slice(0, 3)
    return PRODUCTS.filter((product) => product.includes(this.query))
  }

  private async act(id: string): Promise<{ note?: string }> {
    if (this.pageKey === 'detail') {
      if (id === 'r6') {
        this.pop()
        return {}
      }
      if (id === 'r8') {
        this.consoleRecords.push({ level: 'info', text: `cart:add ${this.selected}` })
        this.networkRecords.push({
          id: `n${this.networkRecords.length + 1}`,
          method: 'POST',
          url: '/api/cart',
          status: 200,
          ms: 35,
        })
        return { note: 'cart:add ok' }
      }
      throw new AxiError('NO_SUCH_REF', `ref r${id.replace(/^r/, '')} does not exist on ${this.pageKey}`)
    }

    if (id === 'r2') {
      this.stack.push(this.pageKey)
      this.pageKey = 'search'
      this.networkRecords.push({
        id: `n${this.networkRecords.length + 1}`,
        method: 'GET',
        url: `/api/search?q=${encodeURIComponent(this.query)}`,
        status: 200,
        ms: 28,
      })
      return {}
    }

    if (id === 'r3' || id === 'r4' || id === 'r5') {
      const label = this.nodes().find((node) => node.id === id)?.label ?? ''
      if (!label) throw new AxiError('NO_SUCH_REF', `ref @${id} does not exist on ${this.pageKey}`)
      this.selected = label
      this.stack.push(this.pageKey)
      this.pageKey = 'detail'
      return {}
    }

    if (id === 'r6') {
      this.pop()
      return {}
    }

    throw new AxiError('NO_SUCH_REF', `ref @${id} does not exist on ${this.pageKey}`)
  }

  private pop(): void {
    this.pageKey = this.stack.pop() ?? 'index'
  }
}
