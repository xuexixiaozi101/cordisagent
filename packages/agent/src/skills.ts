/**
 * Lightweight Agent Skills loader. A skill is a directory containing
 * `SKILL.md`; only its name, description, and path are advertised in the
 * system prompt. Full instructions stay on disk until the model or user asks
 * for them, which keeps the prompt small.
 *
 * @module @cordisjs/plugin-agent/skills
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { Context, Service } from 'cordis'

/** One discovered skill. */
export interface Skill {
  name: string
  description: string
  instructions: string
  path: string
}

export interface SkillsConfig {
  /** Directories containing skill subdirectories. Defaults to `<cwd>/skills` and `<cwd>/.agents/skills`. */
  dirs?: string[]
  cwd?: string
  enabled?: boolean
}

const MAX_SKILLS = 100

/** Discover `SKILL.md` files and keep the first definition of each name. */
export function loadSkills(dirs: string[]): Skill[] {
  const skills: Skill[] = []
  const seen = new Set<string>()
  for (const dir of dirs) {
    let entries
    try {
      entries = readdirSync(resolve(dir), { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (skills.length >= MAX_SKILLS) return skills
      if (!entry.isDirectory()) continue
      const file = join(resolve(dir), entry.name, 'SKILL.md')
      if (!existsSync(file) || !statSync(file).isFile()) continue
      let raw: string
      try {
        raw = readFileSync(file, 'utf8')
      } catch {
        continue
      }
      const { meta, body } = parseFrontmatter(raw)
      const name = (meta.name || entry.name).trim()
      if (!name || seen.has(name) || !body.trim()) continue
      seen.add(name)
      skills.push({
        name,
        description: (meta.description || firstLine(body) || name).trim(),
        instructions: body.trim(),
        path: file,
      })
    }
  }
  return skills.sort((a, b) => a.name.localeCompare(b.name))
}

/** Render the compact skill catalog that goes into the system prompt. */
export function skillsPrompt(skills: Skill[], cwd = process.cwd()): string {
  if (skills.length === 0) return ''
  const lines = skills.map(skill =>
    `- ${skill.name}: ${skill.description} (read \`${relative(cwd, skill.path) || skill.path}\`)`,
  )
  return [
    '## Skills',
    'Skills are available on demand. Read the listed SKILL.md only when the task matches;',
    'do not load every skill up front.',
    ...lines,
  ].join('\n')
}

/** Loaded skill registry; also contributes the catalog to the system prompt. */
export class SkillsService extends Service {
  static inject = ['systemPrompt']

  private readonly skills: Skill[]

  constructor(ctx: Context, config: SkillsConfig = {}) {
    super(ctx, 'skills')
    const cwd = resolve(config.cwd ?? process.cwd())
    const dirs = config.enabled === false
      ? []
      : config.dirs ?? [join(cwd, 'skills'), join(cwd, '.agents', 'skills')]
    this.skills = loadSkills(dirs)
    if (this.skills.length > 0) {
      ctx.systemPrompt.register({
        name: 'skills',
        order: -70,
        content: () => skillsPrompt(this.skills, cwd),
      })
    }
  }

  list(): Skill[] {
    return [...this.skills]
  }

  get(name: string): Skill | undefined {
    return this.skills.find(skill => skill.name === name)
  }
}

export default SkillsService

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
