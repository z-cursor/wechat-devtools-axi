import type { Snapshot } from './types.js'
import { makeRef } from './refs.js'
import { q } from './toon.js'

export function renderSnapshot(snapshot: Snapshot, full = false): string {
  const lines = [`RootPage ${q(snapshot.page.title)}`]

  for (const node of snapshot.nodes) {
    const indent = '  '.repeat(node.depth)
    const value = node.value !== undefined ? ` value=${q(node.value)}` : ''
    lines.push(`${indent}uid=${makeRef(snapshot.gen, node.id)} ${node.role} ${q(node.label)}${value}`)
  }

  return truncate(lines.join('\n'), full)
}

export function truncate(text: string, full: boolean, limit = 16000): string {
  if (full || text.length <= limit) return text

  const lastNewline = text.lastIndexOf('\n', limit)
  const cutAt = lastNewline > 0 ? lastNewline : limit
  return `${text.slice(0, cutAt)}\n... (truncated, ${text.length} chars total — use --full to see complete snapshot)`
}
