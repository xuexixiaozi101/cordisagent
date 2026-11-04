/**
 * Lightweight prompt templates: Markdown files under `prompts/` become slash
 * commands. This is intentionally smaller than a skill system: no executable
 * hooks, no recursive discovery, just reusable prompt text with arguments.
 *
 * @module @cordisjs/plugin-agent/prompt-templates
 */

import { readdirSync, readFileSync } from 'node:fs'
import { basename, join } from 'node:path'

/** One Markdown prompt template. */
export interface PromptTemplate {
  /** Command name, derived from the filename without `.md`. */
  name: string
  description: string
  argumentHint?: string
  body: string
  source: string
}

/** Load direct `*.md` children of `dir`; missing or invalid files are skipped. */
export function loadPromptTemplates(dir: string): PromptTemplate[] {
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return []
  }
  const templates: PromptTemplate[] = []
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.md')) continue
    const source = join(dir, entry.name)
    let raw: string
    try {
      raw = readFileSync(source, 'utf8')
    } catch {
      continue
    }
    const name = basename(entry.name, '.md')
    if (!name) continue
    const { meta, body } = parseFrontmatter(raw)
    if (!body.trim()) continue
    templates.push({
      name,
      description: meta.description || firstLine(body) || name,
      ...meta['argument-hint'] ? { argumentHint: meta['argument-hint'] } : {},
      body,
      source,
    })
  }
  return templates.sort((a, b) => a.name.localeCompare(b.name))
}

/** Expand positional and aggregate placeholders in a template body. */
export function expandPromptTemplate(template: PromptTemplate, input = ''): string {
  const args = splitArguments(input)
  return template.body
    .replace(/\$\{(\d+):-([^}]*)\}/g, (_match, index: string, fallback: string) =>
      args[Number(index) - 1] ?? fallback)
    .replace(/\$\{@:-([^}]*)\}/g, (_match, fallback: string) =>
      args.length > 0 ? args.join(' ') : fallback)
    .replace(/\$\{@:(\d+)(?::(\d+))?\}/g, (_match, start: string, count?: string) => {
      const from = Math.max(0, Number(start) - 1)
      return (count === undefined ? args.slice(from) : args.slice(from, from + Number(count))).join(' ')
    })
    .replace(/\$ARGUMENTS|\$@/g, args.join(' '))
    .replace(/\$([1-9])/g, (_match, index: string) => args[Number(index) - 1] ?? '')
}

/** Split shell-like arguments, supporting single and double quotes. */
export function splitArguments(input: string): string[] {
  const args: string[] = []
  let current = ''
  let quote: '"' | "'" | undefined
  let started = false
  for (const char of input) {
    if (quote) {
      if (char === quote) quote = undefined
      else current += char
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      started = true
      continue
    }
    if (/\s/.test(char)) {
      if (started) {
        args.push(current)
        current = ''
        started = false
      }
      continue
    }
    current += char
    started = true
  }
  if (started) args.push(current)
  return args
}

function parseFrontmatter(raw: string): { meta: Record<string, string>; body: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(raw)
  if (!match) return { meta: {}, body: raw }
  const meta: Record<string, string> = {}
  for (const line of match[1].split(/\r?\n/)) {
    const separator = line.indexOf(':')
    if (separator < 1) continue
    const key = line.slice(0, separator).trim()
    const value = line.slice(separator + 1).trim()
    if (key) meta[key] = value.replace(/^["']|["']$/g, '')
  }
  return { meta, body: raw.slice(match[0].length) }
}

function firstLine(body: string): string | undefined {
  return body.split(/\r?\n/).map(line => line.trim()).find(Boolean)
}

export default loadPromptTemplates
