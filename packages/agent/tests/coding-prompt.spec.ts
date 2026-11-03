import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from 'cordis'
import { codingPrompt, discoverContextFiles } from '../src/index.js'
import { ScriptedAdapter, mountServices, text } from './helpers.js'

const dirs: string[] = []

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'agent-prompt-'))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('coding prompt', () => {
  it('discovers AGENTS.md from the git root to cwd and renders it', async () => {
    const dir = tempDir()
    mkdirSync(join(dir, '.git'))
    mkdirSync(join(dir, 'src'))
    writeFileSync(join(dir, 'AGENTS.md'), 'Root rule: use pnpm.')
    writeFileSync(join(dir, 'src', 'AGENTS.md'), 'Nested rule: keep changes small.')
    const cwd = join(dir, 'src')

    expect(discoverContextFiles(cwd)).toEqual([
      join(dir, 'AGENTS.md'),
      join(dir, 'src', 'AGENTS.md'),
    ])

    const adapter = new ScriptedAdapter([text('ok')])
    const ctx = new Context()
    await mountServices(ctx)
    await ctx.plugin(codingPrompt, { cwd })
    ctx.llm.register('mock', adapter)
    const agent = ctx.agents.create({ provider: 'mock', model: 'mock' })

    agent.send('hi')
    await agent.whenIdle()

    const system = adapter.calls[0].system ?? ''
    expect(system).toContain('You are a coding agent')
    expect(system).toContain(`Working directory: ${cwd}`)
    expect(system).toContain('Root rule: use pnpm.')
    expect(system).toContain('Nested rule: keep changes small.')
    await ctx.fiber.dispose()
  })

  it('honours explicit context files and skips missing ones', async () => {
    const dir = tempDir()
    writeFileSync(join(dir, 'extra.md'), 'Extra instruction.')
    expect(discoverContextFiles(dir, ['extra.md', 'missing.md'])).toEqual([join(dir, 'extra.md')])
  })
})
