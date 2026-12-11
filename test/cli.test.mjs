import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const cli = join(process.cwd(), 'dist', 'bin', 'wx-axi.js')
const home = mkdtempSync(join(tmpdir(), 'wx-axi-test-'))
const env = {
  ...process.env,
  WX_AXI_HOME: home,
  WX_AXI_PORT: '19421',
  WX_AXI_DRIVER: 'mock',
}

function run(args) {
  return spawnSync(process.execPath, [cli, ...args], {
    encoding: 'utf8',
    env,
    timeout: 30_000,
  })
}

test('open, tap, stale ref, assert, stop', () => {
  try {
    let result = run(['open', 'C:\\demo\\mini'])
    assert.equal(result.status, 0, result.stdout + result.stderr)
    assert.match(result.stdout, /uid=g1:r1/)
    assert.match(result.stdout, /pages\/index\/index/)

    result = run(['tap', '@g1:r3'])
    assert.equal(result.status, 0, result.stdout + result.stderr)
    assert.match(result.stdout, /pages\/detail\/index/)

    result = run(['tap', '@g1:r3'])
    assert.equal(result.status, 1)
    assert.match(result.stdout, /STALE_REF/)

    result = run(['snapshot'])
    assert.equal(result.status, 0, result.stdout + result.stderr)
    assert.match(result.stdout, /商品详情/)

    result = run(['assert', '加入购物车'])
    assert.equal(result.status, 0, result.stdout + result.stderr)
    assert.match(result.stdout, /assert: ok/)
  } finally {
    run(['stop'])
  }
})
