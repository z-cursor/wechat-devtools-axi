import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AutomatorDriver } from '../dist/src/driver/automator.js'

/**
 * The real driver is exercised against a fake automator that mirrors the
 * miniprogram-automator surface. This covers the ref registry, generation
 * stamps, fill/submit, console capture, network capture, compile fallback,
 * and status without requiring WeChat DevTools on the machine.
 */

function element(tagName, options = {}) {
  return {
    tagName,
    async text() {
      return options.text ?? ''
    },
    async attribute(name) {
      return options.attributes?.[name] ?? ''
    },
    async value() {
      return options.value
    },
    ...(options.input
      ? {
          async input(value) {
            options.input(value)
          },
        }
      : {}),
    async tap() {
      await options.onTap?.()
    },
    async $() {
      return null
    },
    async $$() {
      return []
    },
  }
}

function page(path, elements) {
  return {
    path,
    query: {},
    async $(selector) {
      return selector === '*' ? (elements[0] ?? null) : null
    },
    async $$() {
      return elements
    },
    async waitFor() {},
    async callMethod() {},
    async data() {
      return {}
    },
  }
}

test('automator driver: refs, fill, tap, console, network, compile', async () => {
  const project = mkdtempSync(join(tmpdir(), 'wx-axi-automator-'))
  writeFileSync(
    join(project, 'app.json'),
    JSON.stringify({ pages: ['pages/index/index'], window: { navigationBarTitleText: '演示' } }),
  )
  writeFileSync(join(project, 'project.config.json'), JSON.stringify({ appid: 'demo' }))
  mkdirSync(join(project, 'pages', 'index'), { recursive: true })
  writeFileSync(
    join(project, 'pages', 'index', 'index.json'),
    JSON.stringify({ navigationBarTitleText: '首页' }),
  )

  const state = { query: '', page: null, path: 'pages/index/index' }
  const listeners = new Map()

  const searchButton = element('button', {
    text: '搜索',
    onTap: () => {
      state.page = searchPage
      state.path = 'pages/search/index'
    },
  })
  const textbox = element('input', {
    attributes: { placeholder: '搜索' },
    value: '',
    input: (value) => {
      state.query = value
    },
  })
  const product = element('view', {
    text: '沙发 ¥1999',
    attributes: { class: 'product-item' },
    onTap: () => {
      state.page = detailPage
      state.path = 'pages/detail/index'
    },
  })
  const indexPage = page('pages/index/index', [textbox, searchButton, product])

  const detailPage = page('pages/detail/index', [
    element('text', { text: '商品详情' }),
    element('button', { text: '加入购物车' }),
  ])

  const searchPage = page('pages/search/index', [
    textbox,
    searchButton,
    element('view', { text: '沙发 ¥1999', attributes: { class: 'product-item' } }),
  ])

  state.page = indexPage

  const mini = {
    async currentPage() {
      return state.page
    },
    async pageStack() {
      return [state.page]
    },
    async reLaunch(url) {
      state.path = url
      state.page = indexPage
      return state.page
    },
    async navigateBack() {
      state.page = indexPage
      state.path = 'pages/index/index'
      return state.page
    },
    async evaluate(fn) {
      return typeof fn === 'function' ? fn() : fn
    },
    async screenshot({ path }) {
      writeFileSync(path, Buffer.from([1, 2, 3, 4]))
    },
    on(event, listener) {
      listeners.set(event, listener)
      return this
    },
    async send() {
      throw new Error('Tool.recompile is not supported by this build')
    },
    async disconnect() {},
  }

  const automator = {
    async launch() {
      return mini
    },
    async connect() {
      return mini
    },
  }

  let clock = 0
  const driver = new AutomatorDriver(automator, {
    cliPath: 'fake-cli',
    skipCliCheck: true,
    home: join(project, '.wx-axi'),
    sleep: async (ms) => {
      clock += ms
    },
    now: () => clock,
  })

  globalThis.wx = {
    request(options) {
      options.success?.({ statusCode: 200, data: { ok: true } })
      options.complete?.({})
      return 1
    },
  }

  try {
    const opened = await driver.open(project)
    assert.equal(opened.page.title, '首页')
    assert.equal(opened.snapshot.gen, 1)
    assert.ok(opened.snapshot.nodes.some((node) => node.role === 'textbox'))
    assert.ok(opened.snapshot.nodes.some((node) => node.role === 'listitem'))

    const textboxRef = opened.snapshot.nodes.find((node) => node.role === 'textbox').id
    const filled = await driver.fill(`@g1:${textboxRef}`, '沙发')
    assert.equal(state.query, '沙发')
    assert.equal(filled.snapshot.gen, 2)

    const item = filled.snapshot.nodes.find((node) => node.role === 'listitem')
    const tapped = await driver.tap(`@g2:${item.id}`)
    assert.equal(tapped.page.path, 'pages/detail/index')
    assert.ok(tapped.snapshot.nodes.some((node) => node.label === '商品详情'))

    await assert.rejects(
      () => driver.tap(`@g2:${item.id}`),
      (error) => error.code === 'STALE_REF',
    )

    await assert.rejects(
      () => driver.back(),
      (error) => error.code === 'NO_HISTORY',
    )

    const assertion = await driver.assertText('加入购物车')
    assert.equal(assertion.ok, true)
    assert.equal(assertion.count, 1)

    listeners.get('console')?.({ type: 'error', args: ['boom', { code: 500 }] })
    const errors = await driver.console(true)
    assert.equal(errors.length, 1)
    assert.match(errors[0].text, /boom/)

    globalThis.wx.request({
      url: '/api/cart',
      method: 'POST',
      success() {},
      complete() {},
    })
    const records = await driver.network({ grep: 'cart' })
    assert.equal(records.length, 1)
    assert.equal(records[0].method, 'POST')
    assert.equal(records[0].status, 200)
    assert.match(records[0].body, /"ok":true/)

    const compiled = await driver.compile()
    assert.equal(compiled.ok, true)
    assert.match(compiled.note, /page reloaded/)

    const pages = await driver.pages()
    assert.equal(pages[0].active, true)

    const shot = await driver.shot(join(project, 'shot.png'))
    assert.equal(shot.bytes, 4)

    const status = driver.status()
    assert.equal(status.driver, 'automator')
    assert.equal(status.project, project)
    assert.ok(status.automatorPort > 0)
  } finally {
    await driver.close()
    delete globalThis.wx
    delete globalThis.__wxAxiNet
  }
})

test('automator driver: restarts DevTools once and retries a dead page channel', async () => {
  const project = mkdtempSync(join(tmpdir(), 'wx-axi-recover-'))
  writeFileSync(join(project, 'app.json'), JSON.stringify({ pages: ['pages/index/index'] }))

  const stuckPage = {
    path: 'pages/index/index',
    query: {},
    async $(selector) {
      return null
    },
    async $$() {
      return new Promise(() => {})
    },
    async waitFor() {},
    async callMethod() {},
    async data() {
      return {}
    },
  }
  const healthyPage = page('pages/index/index', [element('button', { text: '重试成功' })])

  let launches = 0
  const miniFor = (target) => ({
    async currentPage() {
      return target
    },
    async pageStack() {
      return [target]
    },
    async reLaunch() {
      return target
    },
    async navigateBack() {
      return target
    },
    async evaluate(fn) {
      return typeof fn === 'function' ? fn() : fn
    },
    async screenshot() {},
    on() {
      return this
    },
    async send() {
      throw new Error('Tool.recompile is not supported by this build')
    },
    async disconnect() {},
  })

  const automator = {
    async launch() {
      launches += 1
      return miniFor(launches === 1 ? stuckPage : healthyPage)
    },
    async connect() {
      return miniFor(stuckPage)
    },
  }

  let restarts = 0
  const previous = process.env.WX_AXI_QUERY_TIMEOUT_MS
  process.env.WX_AXI_QUERY_TIMEOUT_MS = '50'

  const driver = new AutomatorDriver(automator, {
    cliPath: 'fake-cli',
    skipCliCheck: true,
    home: join(project, '.wx-axi'),
    restartIde: async () => {
      restarts += 1
    },
    sleep: async () => {},
    now: () => 0,
  })

  try {
    const opened = await driver.open(project)
    assert.equal(launches, 2)
    assert.equal(restarts, 1)
    assert.match(opened.recovered, /restarted DevTools/)
    assert.ok(opened.snapshot.nodes.some((node) => node.label === '重试成功'))
  } finally {
    if (previous === undefined) delete process.env.WX_AXI_QUERY_TIMEOUT_MS
    else process.env.WX_AXI_QUERY_TIMEOUT_MS = previous
    await driver.close()
    delete globalThis.wx
    delete globalThis.__wxAxiNet
  }
})

test('automator driver: surfaces PAGE_UNRESPONSIVE after a single restart', async () => {
  const project = mkdtempSync(join(tmpdir(), 'wx-axi-recover-fail-'))
  writeFileSync(join(project, 'app.json'), JSON.stringify({ pages: ['pages/index/index'] }))

  const stuckPage = {
    path: 'pages/index/index',
    query: {},
    async $(selector) {
      return null
    },
    async $$() {
      return new Promise(() => {})
    },
    async waitFor() {},
    async callMethod() {},
    async data() {
      return {}
    },
  }
  const mini = {
    async currentPage() {
      return stuckPage
    },
    async pageStack() {
      return [stuckPage]
    },
    async reLaunch() {},
    async navigateBack() {},
    async evaluate(fn) {
      return typeof fn === 'function' ? fn() : fn
    },
    async screenshot() {},
    on() {
      return this
    },
    async send() {
      throw new Error('unsupported')
    },
    async disconnect() {},
  }

  let launches = 0
  let restarts = 0
  const previous = process.env.WX_AXI_QUERY_TIMEOUT_MS
  process.env.WX_AXI_QUERY_TIMEOUT_MS = '50'

  const driver = new AutomatorDriver(
    {
      async launch() {
        launches += 1
        return mini
      },
      async connect() {
        return mini
      },
    },
    {
      cliPath: 'fake-cli',
      skipCliCheck: true,
      home: join(project, '.wx-axi'),
      restartIde: async () => {
        restarts += 1
      },
      sleep: async () => {},
      now: () => 0,
    },
  )

  try {
    await assert.rejects(
      () => driver.open(project),
      (error) => error.code === 'PAGE_UNRESPONSIVE',
    )
    assert.equal(launches, 2)
    assert.equal(restarts, 1)
  } finally {
    if (previous === undefined) delete process.env.WX_AXI_QUERY_TIMEOUT_MS
    else process.env.WX_AXI_QUERY_TIMEOUT_MS = previous
    await driver.close()
    delete globalThis.wx
    delete globalThis.__wxAxiNet
  }
})

test('automator driver: recovers a mid-session dead page channel', async () => {
  const project = mkdtempSync(join(tmpdir(), 'wx-axi-midrecover-'))
  writeFileSync(join(project, 'app.json'), JSON.stringify({ pages: ['pages/index/index'] }))

  let stuck = false
  const healthyPage = page('pages/index/index', [element('button', { text: '恢复成功' })])
  const stuckPage = {
    path: 'pages/index/index',
    query: {},
    async $(selector) {
      return null
    },
    async $$() {
      return new Promise(() => {})
    },
    async waitFor() {},
    async callMethod() {},
    async data() {
      return {}
    },
  }
  const mini = {
    async currentPage() {
      return stuck ? stuckPage : healthyPage
    },
    async pageStack() {
      return [stuck ? stuckPage : healthyPage]
    },
    async reLaunch() {},
    async navigateBack() {},
    async evaluate(fn) {
      return typeof fn === 'function' ? fn() : fn
    },
    async screenshot() {},
    on() {
      return this
    },
    async send() {
      throw new Error('unsupported')
    },
    async disconnect() {},
  }

  let launches = 0
  let restarts = 0
  let clock = 0
  const previous = process.env.WX_AXI_QUERY_TIMEOUT_MS
  process.env.WX_AXI_QUERY_TIMEOUT_MS = '50'

  const driver = new AutomatorDriver(
    {
      async launch() {
        launches += 1
        return mini
      },
      async connect() {
        return mini
      },
    },
    {
      cliPath: 'fake-cli',
      skipCliCheck: true,
      home: join(project, '.wx-axi'),
      restartIde: async () => {
        restarts += 1
        stuck = false
      },
      sleep: async (ms) => {
        clock += ms
      },
      now: () => clock,
    },
  )

  try {
    const opened = await driver.open(project)
    assert.ok(opened.snapshot.nodes.some((node) => node.label === '恢复成功'))

    stuck = true
    const recovered = await driver.snapshot()
    assert.ok(recovered.nodes.some((node) => node.label === '恢复成功'))
    assert.equal(restarts, 1)
    assert.equal(launches, 2)
  } finally {
    if (previous === undefined) delete process.env.WX_AXI_QUERY_TIMEOUT_MS
    else process.env.WX_AXI_QUERY_TIMEOUT_MS = previous
    await driver.close()
    delete globalThis.wx
    delete globalThis.__wxAxiNet
  }
})

test('automator driver: reports ACTION_LOST when the channel dies during tap', async () => {
  const project = mkdtempSync(join(tmpdir(), 'wx-axi-actionlost-'))
  writeFileSync(join(project, 'app.json'), JSON.stringify({ pages: ['pages/index/index'] }))

  let stuck = false
  const target = element('button', { text: '可点击' })
  const healthyPage = page('pages/index/index', [target])
  const stuckPage = {
    path: 'pages/index/index',
    query: {},
    async $(selector) {
      return null
    },
    async $$() {
      return new Promise(() => {})
    },
    async waitFor() {},
    async callMethod() {},
    async data() {
      return {}
    },
  }
  const mini = {
    async currentPage() {
      return stuck ? stuckPage : healthyPage
    },
    async pageStack() {
      return [stuck ? stuckPage : healthyPage]
    },
    async reLaunch() {},
    async navigateBack() {},
    async evaluate(fn) {
      return typeof fn === 'function' ? fn() : fn
    },
    async screenshot() {},
    on() {
      return this
    },
    async send() {
      throw new Error('unsupported')
    },
    async disconnect() {},
  }

  let restarts = 0
  let clock = 0
  const previous = process.env.WX_AXI_QUERY_TIMEOUT_MS
  process.env.WX_AXI_QUERY_TIMEOUT_MS = '50'

  const driver = new AutomatorDriver(
    {
      async launch() {
        return mini
      },
      async connect() {
        return mini
      },
    },
    {
      cliPath: 'fake-cli',
      skipCliCheck: true,
      home: join(project, '.wx-axi'),
      restartIde: async () => {
        restarts += 1
        stuck = false
      },
      sleep: async (ms) => {
        clock += ms
      },
      now: () => clock,
    },
  )

  try {
    const opened = await driver.open(project)
    assert.ok(opened.snapshot.nodes.some((node) => node.label === '可点击'))

    stuck = true
    await assert.rejects(
      () => driver.tap('@g1:r1'),
      (error) => error.code === 'ACTION_LOST',
    )
    assert.equal(restarts, 1)
  } finally {
    if (previous === undefined) delete process.env.WX_AXI_QUERY_TIMEOUT_MS
    else process.env.WX_AXI_QUERY_TIMEOUT_MS = previous
    await driver.close()
    delete globalThis.wx
    delete globalThis.__wxAxiNet
  }
})
