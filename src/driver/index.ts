import { AxiError } from '../errors.js'
import { createAutomatorDriver } from './automator.js'
import { MockDriver } from './mock.js'
import type { Driver } from './types.js'

export function driverKind(): string {
  return process.env.WX_AXI_DRIVER ?? 'automator'
}

export async function createDriver(kind = driverKind()): Promise<Driver> {
  switch (kind) {
    case 'mock':
      return new MockDriver()
    case 'automator':
      return createAutomatorDriver()
    default:
      throw new AxiError('BAD_DRIVER', `unknown driver "${kind}"; use mock or automator`)
  }
}
