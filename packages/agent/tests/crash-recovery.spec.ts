import { appendFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from 'cordis'
import { createUserMessage } from '../src/index.js'
import { mountServices } from './helpers.js'

const dirs: string[] = []

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'agent-crash-'))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('crash recovery', () => {
  it('ignores a torn trailing JSONL line and keeps earlier events', async () => {
    const dir = tempDir()
    const first = new Context()
    await mountServices(first, { sessions: { dir } })
    const session = first.sessions.create('crash-1')
    session.append('user/message', { turn: 0, message: createUserMessage('survives') })
    await first.fiber.dispose()

    appendFileSync(join(dir, 'crash-1.jsonl'), '{"type":"assistant/message","data":', 'utf8')

    const second = new Context()
    await mountServices(second, { sessions: { dir } })
    const resumed = second.sessions.open('crash-1')
    expect(resumed.events).toHaveLength(1)
    expect(resumed.deriveMessages().map(message => message.role)).toEqual(['user'])
    await second.fiber.dispose()
  })
})
