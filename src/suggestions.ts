import type { NodeInfo, Snapshot } from './types.js'
import { makeRef } from './refs.js'

export function suggest(snapshot: Snapshot, command: string): string[] {
  const ref = (node: NodeInfo) => `@${makeRef(snapshot.gen, node.id)}`
  const inputs = snapshot.nodes.filter((node) => node.role === 'textbox')
  const buttons = snapshot.nodes.filter((node) => node.role === 'button')
  const actionableButtons = buttons.filter((button) => !/返回|back/i.test(button.label))
  const items = snapshot.nodes.filter((node) => node.role === 'listitem')
  const suggestions: string[] = []

  if (command === 'fill') {
    const submit = buttons.find((button) =>
      /搜索|提交|发送|确定|登录|submit|search|send/i.test(button.label),
    )
    if (submit) suggestions.push(`Run \`wx-axi tap ${ref(submit)}\` to submit the form`)
  } else if (inputs.length > 0) {
    suggestions.push(`Run \`wx-axi fill ${ref(inputs[0])} "<text>" --submit\` to search`)
  }

  if (items.length > 0) {
    suggestions.push(`Run \`wx-axi tap ${ref(items[0])}\` to open "${items[0].label}"`)
  } else if (actionableButtons.length > 0) {
    suggestions.push(`Run \`wx-axi tap ${ref(actionableButtons[0])}\` to tap "${actionableButtons[0].label}"`)
  }

  suggestions.push('Run `wx-axi console --errors` to check runtime errors')

  if (snapshot.nodes.length > 5) {
    suggestions.push('Run `wx-axi snapshot --full` to see the whole tree')
  }

  const seen = new Set<string>()
  return suggestions
    .filter((line) => {
      if (seen.has(line)) return false
      seen.add(line)
      return true
    })
    .slice(0, 4)
}
