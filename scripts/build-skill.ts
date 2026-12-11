import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createSkillMarkdown } from '../src/skill.js'

const root = fileURLToPath(new URL('..', import.meta.url))
const outDir = path.join(root, 'skills', 'wechat-devtools-axi')
const outFile = path.join(outDir, 'SKILL.md')

fs.mkdirSync(outDir, { recursive: true })
const markdown = createSkillMarkdown()
fs.writeFileSync(outFile, markdown)

process.stdout.write(`wrote skills/wechat-devtools-axi/SKILL.md (${markdown.length} chars)\n`)
