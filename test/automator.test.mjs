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
