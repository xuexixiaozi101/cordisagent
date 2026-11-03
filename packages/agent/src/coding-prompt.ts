/**
 * Default coding prompt and project-context discovery.
 *
 * The harness mounts this plugin by default so a bare agent knows it is working
 * in a repository, how to use its tools, and which `AGENTS.md` instructions
 * apply. Embedders can pass `codingPrompt: false` to opt out.
 *
 * @module @cordisjs/plugin-agent/coding-prompt
 */

import { existsSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import type { Context } from 'cordis'
import { truncateHead } from './truncate.ts'

/** Configuration for {@link codingPrompt}. */
export interface CodingPromptConfig {
  /** Working directory used for context discovery and environment text. Default `process.cwd()`. */
  cwd?: string
  /** Explicit context files, relative to `cwd`; omitted discovers `AGENTS.md` up to the git root. */
  contextFiles?: string[]
  /** Per-file byte cap. Default 32 KiB. */
  maxContextFileBytes?: number
  /** Total byte cap across context files. Default 64 KiB. */
  maxContextBytes?: number
  /** Set to `false` to disable all default sections. */
  enabled?: boolean
}

const DEFAULT_MAX_CONTEXT_FILE_BYTES = 32 * 1024
const DEFAULT_MAX_CONTEXT_BYTES = 64 * 1024

/** Core behaviour expected from a coding agent, independent of any one model. */
// eslint-disable-next-line max-len
export const DEFAULT_CODING_PREAMBLE = `You are a coding agent working in a local repository. Use the available tools to inspect the workspace before making claims or edits.

Working rules:
- Read the relevant files before editing them. Prefer targeted edits over rewriting whole files.
- Use \`grep\` and \`find\` to locate code, and \`read\` for the surrounding context.
- Use \`bash\` for builds, tests, and version control checks. Report the actual exit status.
- Never invent files, APIs, command output, or test results. If something is uncertain, inspect it.
- Keep changes minimal and consistent with the existing code. Do not refactor unrelated code.
- Run the most relevant test or check after a change when one exists.
- Do not print secrets or credentials. Avoid destructive commands unless the user asked for them.
- Be concise in prose; spend detail on evidence, tradeoffs, and anything the user must decide.`

/** Mount default prompt sections plus discovered project instructions. */
export const codingPrompt = {
  name: 'coding-prompt',
  inject: ['systemPrompt'],
  apply(ctx: Context, config: CodingPromptConfig = {}): void {
    if (config.enabled === false) return
    const cwd = resolve(config.cwd ?? process.cwd())
    const files = discoverContextFiles(cwd, config.contextFiles)
    const context = readContextFiles(files, cwd, {
      maxContextFileBytes: config.maxContextFileBytes ?? DEFAULT_MAX_CONTEXT_FILE_BYTES,
      maxContextBytes: config.maxContextBytes ?? DEFAULT_MAX_CONTEXT_BYTES,
    })

    ctx.systemPrompt.register({
      name: 'coding-preamble',
      order: -100,
      content: DEFAULT_CODING_PREAMBLE,
    })
    ctx.systemPrompt.register({
      name: 'coding-environment',
      order: -90,
      content: () => renderEnvironment(cwd),
    })
    if (context) {
      ctx.systemPrompt.register({
        name: 'project-context',
        order: -80,
        content: context,
      })
    }
  },
}

/**
 * Find `AGENTS.md` from the git root down to `cwd`. Without a git root, only
 * `cwd` is searched, so a stray ancestor file cannot silently change behaviour.
 * Explicit paths are resolved relative to `cwd` and must exist.
 */
export function discoverContextFiles(cwd: string, explicit?: string[]): string[] {
  if (explicit) {
    return explicit
      .map(file => resolve(cwd, file))
      .filter(file => existsSync(file) && statSync(file).isFile())
  }

  const root = findProjectRoot(cwd)
  const files: string[] = []
  let current = root
  while (true) {
    const file = join(current, 'AGENTS.md')
    if (existsSync(file) && statSync(file).isFile()) files.push(file)
    if (current === cwd) break
    const next = join(current, relative(current, cwd).split(/[\\/]/)[0])
    if (next === current) break
    current = next
  }
  return files
}

/** Read and concatenate context files with readable provenance headers. */
export function readContextFiles(
  files: string[],
  cwd: string,
  limits: { maxContextFileBytes?: number; maxContextBytes?: number } = {},
): string | undefined {
  const perFile = limits.maxContextFileBytes ?? DEFAULT_MAX_CONTEXT_FILE_BYTES
  const total = limits.maxContextBytes ?? DEFAULT_MAX_CONTEXT_BYTES
  let remaining = total
  const sections: string[] = []
  for (const file of files) {
    if (remaining <= 0) break
    let text: string
    try {
      text = readFileSync(file, 'utf8')
    } catch {
      continue
    }
    const truncation = truncateHead(text, { maxBytes: Math.min(perFile, remaining) })
    if (!truncation.content.trim()) continue
    const name = relative(cwd, file) || file
    sections.push(`### ${name}\n${truncation.content.trim()}`)
    remaining -= Buffer.byteLength(truncation.content, 'utf8')
  }
  if (sections.length === 0) return undefined
  return `## Project instructions\n\n${sections.join('\n\n')}`
}

/** Render the stable environment facts the model needs for path decisions. */
export function renderEnvironment(cwd: string): string {
  return [
    '## Environment',
    `- Working directory: ${cwd}`,
    `- Platform: ${process.platform}`,
    `- Node: ${process.version}`,
  ].join('\n')
}

function findProjectRoot(cwd: string): string {
  let current = resolve(cwd)
  while (true) {
    if (existsSync(join(current, '.git'))) return current
    const parent = dirname(current)
    if (parent === current) return resolve(cwd)
    current = parent
  }
}

export default codingPrompt
