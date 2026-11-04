import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from 'cordis'
import { ChatApp } from '../examples/ui/app.ts'
import type { Terminal } from '../examples/ui/terminal.ts'
import { ScriptedAdapter, mountServices, text } from './helpers.js'

const dirs: string[] = []

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'agent-app-'))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** Terminal double that records each rendered frame. */
class FakeTerminal {
  width = 100
  rows = 24
  frames: string[][] = []
  cursors: Array<{ row: number; col: number } | undefined> = []

  invalidate(): void {}

  render(lines: string[], cursor?: { row: number; col: number }): void {
    this.frames.push([...lines])
    this.cursors.push(cursor)
  }

  leave(): void {}
  beep(): void {}

  get frame(): string {
    return (this.frames.at(-1) ?? []).join('\n')
  }
}

type Key = Parameters<ChatApp['handleKey']>[0]

function type(app: ChatApp, value: string): void {
  for (const char of value) {
    const key: Key = char === ' '
      ? { sequence: ' ', name: 'space' }
      : { sequence: char }
    app.handleKey(key)
  }
}

async function seedLongSession(dir: string): Promise<void> {
  const ctx = new Context()
  await mountServices(ctx, { sessions: { dir } })
  const answers = Array.from({ length: 10 }, (_, index) =>
    text(`answer ${index}\n\n${'detail '.repeat(30)}\n\nend ${index}`),
  )
  ctx.llm.register('mock', new ScriptedAdapter(answers))
  const agent = ctx.agents.create({ provider: 'mock', model: 'mock', sessionId: 'long-session' })
  for (let index = 0; index < 10; index++) {
    agent.send(`question ${index}`)
    await agent.whenIdle()
  }
  await ctx.fiber.dispose()
}

async function seedSession(dir: string): Promise<void> {
  const ctx = new Context()
  await mountServices(ctx, { sessions: { dir } })
  ctx.llm.register('mock', new ScriptedAdapter([
    text('first answer'),
    text('second answer'),
  ]))
  const agent = ctx.agents.create({ provider: 'mock', model: 'mock', sessionId: 'ui-session' })
  agent.send('first question')
  await agent.whenIdle()
  agent.send('second question')
  await agent.whenIdle()
  await ctx.fiber.dispose()
}

describe('chat app', () => {
  it('opens the slash palette as soon as / is typed and filters live', async () => {
    const ctx = new Context()
    await mountServices(ctx)
    const agent = ctx.agents.create({ provider: 'mock', model: 'mock' })
    const term = new FakeTerminal()
    const app = new ChatApp(ctx, term as unknown as Terminal, agent)
    app.start()

    type(app, '/')
    expect(term.frame).toContain('commands')
    expect(term.frame).toContain('/resume')
    expect(term.frame).toContain('/name')

    type(app, 'he')
    expect(term.frame).toContain('/help')
    expect(term.frame).not.toContain('/team-message')

    // Tab completes the selected command and closes the palette.
    app.handleKey({ sequence: '\t', name: 'tab' })
    const plain = term.frame.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')
    expect(plain).toContain('❯ /help ')
    expect(term.frame).not.toContain('commands 1')
    app.dispose()
    await ctx.fiber.dispose()
  })

  it('opens @file completion and inserts a path', async () => {
    const ctx = new Context()
    await mountServices(ctx)
    const agent = ctx.agents.create({ provider: 'mock', model: 'mock' })
    const term = new FakeTerminal()
    const app = new ChatApp(ctx, term as unknown as Terminal, agent)
    app.start()

    type(app, '@packages/agent/src/ag')
    expect(term.frame).toContain('files')
    expect(term.frame).toContain('agent.ts')

    app.handleKey({ sequence: '\t', name: 'tab' })
    const plain = term.frame.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')
    expect(plain).toContain('@packages/agent/src/agent.ts ')
    app.dispose()
    await ctx.fiber.dispose()
  })

  it('deletes a non-current session from the resume picker after confirmation', async () => {
    const dir = tempDir()
    const seed = async (id: string, question: string, answer: string): Promise<void> => {
      const ctx = new Context()
      await mountServices(ctx, { sessions: { dir } })
      ctx.llm.register('mock', new ScriptedAdapter([text(answer)]))
      const agent = ctx.agents.create({ provider: 'mock', model: 'mock', sessionId: id })
      agent.send(question)
      await agent.whenIdle()
      await ctx.fiber.dispose()
    }
    await seed('victim', 'victim question', 'victim answer')
    await seed('keep', 'keep question', 'keep answer')

    const ctx = new Context()
    await mountServices(ctx, { sessions: { dir } })
    const session = ctx.sessions.open('keep')
    const agent = ctx.agents.create({ provider: 'mock', model: 'mock', session })
    const term = new FakeTerminal()
    const app = new ChatApp(ctx, term as unknown as Terminal, agent)
    app.start()

    type(app, '/resume')
    app.handleKey({ sequence: '\r', name: 'return' })
    type(app, 'victim')
    // Ctrl-D asks for confirmation instead of deleting immediately.
    app.handleKey({ sequence: '\x04', name: 'd', ctrl: true })
    expect(term.frame).toContain('⚠ 删除')
    expect(ctx.sessions.store!.has('victim')).toBe(true)
    expect(ctx.sessions.get('victim')).toBeDefined()

    app.handleKey({ sequence: 'y', name: 'y' })
    expect(ctx.sessions.store!.has('victim')).toBe(false)
    expect(ctx.sessions.get('victim')).toBeUndefined()
    expect(ctx.sessions.store!.has('keep')).toBe(true)

    // The active session is protected from deletion.
    app.handleKey({ sequence: '\x15', name: 'u', ctrl: true })
    app.handleKey({ sequence: '\x04', name: 'd', ctrl: true })
    expect(term.frame).toContain('不能删除当前正在使用的会话')
    expect(ctx.sessions.store!.has('keep')).toBe(true)
    app.dispose()
    await ctx.fiber.dispose()
  })

  it('opens a restored session at the oldest message and can jump to the bottom', async () => {
    const dir = tempDir()
    await seedLongSession(dir)

    const ctx = new Context()
    await mountServices(ctx, { sessions: { dir } })
    const session = ctx.sessions.open('long-session')
    const agent = ctx.agents.create({ provider: 'mock', model: 'mock', session })
    const term = new FakeTerminal()
    const app = new ChatApp(ctx, term as unknown as Terminal, agent)
    app.start()

    // The viewport starts at the top of the branch, proving all history loaded.
    expect(term.frame).toContain('question 0')
    expect(term.frame).toContain('answer 0')
    expect(term.frame).toContain('下方还有更新内容')

    // Ctrl-End jumps to the newest message.
    app.handleKey({ sequence: '\x1b[4~', name: 'end', ctrl: true })
    expect(term.frame).toContain('question 9')
    expect(term.frame).toContain('answer 9')
    app.dispose()
    await ctx.fiber.dispose()
  })

  it('resumes a session with the full transcript, not only the last message', async () => {
    const dir = tempDir()
    await seedSession(dir)

    const ctx = new Context()
    await mountServices(ctx, { sessions: { dir } })
    const session = ctx.sessions.open('ui-session')
    const agent = ctx.agents.create({ provider: 'mock', model: 'mock', session })
    const term = new FakeTerminal()
    const app = new ChatApp(ctx, term as unknown as Terminal, agent)
    app.start()

    // The initial transcript already contains every turn.
    expect(term.frame).toContain('first question')
    expect(term.frame).toContain('second question')
    expect(term.frame).toContain('first answer')
    expect(term.frame).toContain('second answer')

    // Open the picker through the live palette.
    type(app, '/resume')
    app.handleKey({ sequence: '\r', name: 'return' })
    expect(term.frame).toContain('Resume a session')
    // The preview proves the branch was loaded: title plus the recent turns.
    expect(term.frame).toContain('first question')
    expect(term.frame).toContain('first answer')
    expect(term.frame).toContain('second answer')

    app.handleKey({ sequence: '\r', name: 'return' })
    expect(term.frame).toContain('first question')
    expect(term.frame).toContain('second question')
    expect(term.frame).toContain('first answer')
    expect(term.frame).toContain('second answer')

    // Help overlay and session tree are reachable from the same palette.
    app.handleKey({ sequence: '\x15', name: 'u', ctrl: true })
    type(app, '/help')
    app.handleKey({ sequence: '\r', name: 'return' })
    expect(term.frame).toContain('Cordis Agent · 帮助')
    expect(term.frame).toContain('快捷键')
    app.handleKey({ sequence: '\x1b', name: 'escape' })

    type(app, '/tree')
    app.handleKey({ sequence: '\r', name: 'return' })
    expect(term.frame).toContain('Session tree')
    app.handleKey({ sequence: '\x1b', name: 'escape' })
    app.dispose()
    await ctx.fiber.dispose()
  })
})
