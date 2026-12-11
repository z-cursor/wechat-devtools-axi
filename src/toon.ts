/**
 * Minimal TOON encoder for the output shapes this CLI uses.
 * A production build can swap this for @toon-format/toon without
 * changing the command layer.
 */

export function q(value: unknown): string {
  if (value === null || value === undefined) return 'null'
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  const text = String(value)
  if (text.length === 0) return '""'
  if (/^[A-Za-z0-9_./:@+\-]+$/.test(text)) return text
  return JSON.stringify(text)
}

export function field(key: string, value: unknown): string {
  return `${key}: ${q(value)}`
}

export function inlineObject(value: object): string {
  const pairs = Object.entries(value).map(([key, item]) => `${key}: ${q(item)}`)
  return `{${pairs.join(', ')}}`
}

export function table(name: string, fields: string[], rows: unknown[][]): string[] {
  if (rows.length === 0) return [`${name}: 0 results`]
  return [
    `${name}[${rows.length}]{${fields.join(',')}}:`,
    ...rows.map((row) => `  ${row.map(q).join(',')}`),
  ]
}

export function list(name: string, values: unknown[]): string[] {
  if (values.length === 0) return [`${name}: 0 results`]
  return [`${name}[${values.length}]:`, ...values.map((value) => `  ${q(value)}`)]
}

export function help(lines: string[]): string[] {
  if (lines.length === 0) return []
  return [`help[${lines.length}]:`, ...lines.map((line) => `  ${line}`)]
}
