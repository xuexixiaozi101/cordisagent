import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from 'cordis'
import {
  loadSkills,
  skillsPrompt,
  SkillsService,
} from '../src/index.js'
import { ScriptedAdapter, mountServices, text } from './helpers.js'

const dirs: string[] = []

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'agent-skills-'))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('skills', () => {
  it('loads SKILL.md directories and renders the catalog', () => {
    const dir = tempDir()
    mkdirSync(join(dir, 'pdf-tools'))
    writeFileSync(join(dir, 'pdf-tools', 'SKILL.md'), [
      '---',
      'name: pdf-tools',
      'description: Extract text from PDFs',
      '---',
      'Read references/formats.md first.',
    ].join('\n'))

    const skills = loadSkills([dir])
    expect(skills).toHaveLength(1)
    expect(skills[0].name).toBe('pdf-tools')
    expect(skills[0].description).toBe('Extract text from PDFs')
    expect(skillsPrompt(skills, dir)).toContain('pdf-tools: Extract text from PDFs')
    expect(skillsPrompt(skills, dir)).toContain('pdf-tools/SKILL.md')
  })

  it('registers the catalog in the system prompt', async () => {
    const dir = tempDir()
    mkdirSync(join(dir, 'review'))
    writeFileSync(join(dir, 'review', 'SKILL.md'), '---\ndescription: Review code\n---\nReview carefully.')

    const adapter = new ScriptedAdapter([text('ok')])
    const ctx = new Context()
    await mountServices(ctx)
    await ctx.plugin(SkillsService, { dirs: [dir], cwd: dir })
    ctx.llm.register('mock', adapter)
    const agent = ctx.agents.create({ provider: 'mock', model: 'mock' })

    agent.send('hi')
    await agent.whenIdle()
    expect(adapter.calls[0].system).toContain('## Skills')
    expect(adapter.calls[0].system).toContain('review: Review code')
    await ctx.fiber.dispose()
  })
})
