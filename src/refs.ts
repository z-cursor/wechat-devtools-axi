import { AxiError } from './errors.js'

export interface ParsedRef {
  gen: number | null
  id: string
}

export function parseRef(input: string): ParsedRef {
  const value = input.startsWith('@') ? input.slice(1) : input

  const stamped = /^g(\d+):(r\d+)$/.exec(value)
  if (stamped) return { gen: Number(stamped[1]), id: stamped[2] }

  const bare = /^(r\d+)$/.exec(value)
  if (bare) return { gen: null, id: bare[1] }

  throw new AxiError('BAD_REF', `invalid ref "${input}"; expected @g1:r3`)
}

export function makeRef(gen: number, id: string): string {
  return `g${gen}:${id}`
}

export function checkRef(input: string, currentGen: number): string {
  const { gen, id } = parseRef(input)
  const display = input.startsWith('@') ? input : `@${input}`
  if (gen !== null && gen !== currentGen) {
    throw new AxiError(
      'STALE_REF',
      `ref ${display} is from generation ${gen}; current is ${currentGen}. Run \`wx-axi snapshot\` to refresh refs`,
    )
  }
  return id
}
