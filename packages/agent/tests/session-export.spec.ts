import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from 'cordis'
import {
  createAssistantMessage,
  createUserMessage,
  exportSessionJsonl,
  exportSessionMarkdown,
  writeSessionExport,
} from '../src/index.js'
import { mountServices } from './helpers.js'

const dirs: string[] = []

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'agent-export-'))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('session export', () => {
  it('renders markdown and JSONL for the active branch', async () => {
    const ctx = new Context()
    await mountServices(ctx)
    const session = ctx.sessions.create('export-1')
    session.append('user/message', { turn: 0, message: createUserMessage('hello') })
    session.append('assistant/message', {
      turn: 0,
      step: 0,
      message: createAssistantMessage([
        { type: 'text', text: 'checking' },
        { type: 'tool-call', id: 'c1', name: 'echo', arguments: '{"text":"hi"}' },
      ]),
    })
    session.append('tool/result', {
      turn: 0,
      step: 0,
      message: {
        id: 't1',
        role: 'tool',
        content: [{ type: 'tool-result', id: 'c1', name: 'echo', content: 'echo:hi' }],
      },
    })

    const markdown = exportSessionMarkdown(session)
    expect(markdown).toContain('# Session export-1')
    expect(markdown).toContain('## User')
    expect(markdown).toContain('hello')
    expect(markdown).toContain('### Tool call: echo')
    expect(markdown).toContain('### Tool result: echo')
    expect(markdown).toContain('echo:hi')

    const jsonl = exportSessionJsonl(session)
    const parsed = jsonl.trim().split('\n').map(line => JSON.parse(line))
    expect(parsed).toHaveLength(session.getBranch().length)
    expect(parsed[0].type).toBe('user/message')
    await ctx.fiber.dispose()
  })

  it('writes an export file and creates parent directories', async () => {
    const ctx = new Context()
    await mountServices(ctx)
    const session = ctx.sessions.create('export-2')
    session.append('user/message', { turn: 0, message: createUserMessage('hi') })
    const path = join(tempDir(), 'nested', 'session.jsonl')
    expect(writeSessionExport(session, path)).toBe(path)
    expect(JSON.parse(readFileSync(path, 'utf8').trim()).type).toBe('user/message')
    await ctx.fiber.dispose()
  })
})
