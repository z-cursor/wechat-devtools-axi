import { test } from 'node:test'
import assert from 'node:assert/strict'
import { AutomatorCdp } from '../dist/src/driver/automator-cdp.js'

function fakeMini() {
  let listener = null
  const commands = []
  return {
    commands,
    emit(domain, event, params) {
      listener?.(domain, event, params)
    },
    CDP() {
      return {
        onEvent(callback) {
          listener = callback
        },
        async enable() {
          return {}
        },
        async sendCommand(domain, method, params) {
          commands.push({ domain, method, params })
          if (method === 'getResponseBody') {
            return { body: '{"ok":true}', base64Encoded: false }
          }
          return {}
        },
      }
    },
  }
}

test('automator CDP: captures requests, status, timing and response bodies', async () => {
  const mini = fakeMini()
  const capture = new AutomatorCdp()

  await capture.start(mini)
  assert.equal(capture.status().available, true)

  mini.emit('Network', 'requestWillBeSent', {
    requestId: '1.1',
    type: 'XHR',
    timestamp: 1_000,
    request: { url: 'http://api.test/orders', method: 'POST' },
  })
  mini.emit('Network', 'responseReceived', {
    requestId: '1.1',
    timestamp: 1_000.2,
    response: { status: 201 },
  })
  mini.emit('Network', 'loadingFinished', {
    requestId: '1.1',
    timestamp: 1_000.3,
  })

  await capture.drain(2_000)

  const records = capture.network()
  assert.equal(records.length, 1)
  assert.equal(records[0].method, 'POST')
  assert.equal(records[0].url, 'http://api.test/orders')
  assert.equal(records[0].status, 201)
  assert.equal(records[0].ms, 300)
  assert.equal(records[0].body, '{"ok":true}')
  assert.equal(mini.commands.filter((c) => c.method === 'getResponseBody').length, 1)
})

test('automator CDP: ignores asset traffic and survives a missing bridge', async () => {
  const mini = fakeMini()
  const capture = new AutomatorCdp()
  await capture.start(mini)

  mini.emit('Network', 'requestWillBeSent', {
    requestId: '2.1',
    type: 'Image',
    timestamp: 1_000,
    request: { url: 'http://api.test/logo.png', method: 'GET' },
  })
  assert.equal(capture.network().length, 0)

  const bare = new AutomatorCdp()
  await bare.start({})
  assert.equal(bare.status().available, false)
  assert.match(bare.status().error, /CDP bridge/)
})
