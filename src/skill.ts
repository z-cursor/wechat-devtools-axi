export const SKILL_DESCRIPTION =
  'Drive WeChat Mini Program DevTools from an agent via a token-efficient CLI: open a project, snapshot the page, tap/fill by ref, assert content, and inspect console/network evidence.'

export const MAX_SKILL_MARKDOWN_CHARS = 2500

export function createSkillMarkdown(): string {
  const description = JSON.stringify(SKILL_DESCRIPTION)

  const markdown = `---
name: wechat-devtools-axi
description: ${description}
user-invocable: false
metadata:
  hermes:
    tags: ["wechat", "miniprogram", "devtools", "automation", "e2e"]
    category: automation
---

# wechat-devtools-axi

Agent-ergonomic CLI for WeChat Mini Program DevTools.

Use it for real Mini Program E2E work: open or attach a project, snapshot the current page, tap and fill by ref, assert content, and inspect console and network evidence.

Skip it when the task is plain file editing or when a plain HTTP request is enough.

## Current guidance lives in the CLI

Installed copies go stale. The CLI is the source of truth:

- \`npx -y wechat-devtools-axi --help\`
- \`npx -y wechat-devtools-axi <command> --help\`

Follow the \`help[]\` hints printed after every command.

## Invocation

No global install is required. Run commands with \`npx -y wechat-devtools-axi <command>\`.
If output suggests a follow-up starting with \`wx-axi\`, run it as \`npx -y wechat-devtools-axi ...\`.
Requires WeChat DevTools; set \`WX_AXI_CLI\` to \`cli.bat\` (Windows) or \`cli\` (macOS) if it is not in a standard location.
Electron CDP capture is on by default, which is what gives \`network --body\` response bodies; if DevTools was already running, add \`--cdp-restart\` to \`open\`.

## Refs

Snapshots tag interactive nodes as \`@g1:r3\`. The \`gN\` generation changes on every snapshot. A stale ref fails with \`STALE_REF\`; run \`snapshot\` again instead of guessing.
`

  if (markdown.length > MAX_SKILL_MARKDOWN_CHARS) {
    throw new Error(
      `SKILL.md is ${markdown.length} chars, over the ${MAX_SKILL_MARKDOWN_CHARS} limit`,
    )
  }
  return markdown
}
