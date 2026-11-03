import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from 'cordis'
import {
  createAssistantMessage,
  createUserMessage,
  summarizeSession,
  type SessionEvent,
} from '../src/index.js'
import { ScriptedAdapter, mountServices, text } from './helpers.js'

const dirs: string[] = []

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'agent-features-'))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('agent features', () => {
  it('renders registered system-prompt sections', async () => {
    const adapter = new ScriptedAdapter([text('ok')])
    const ctx = new Context()
    await mountServices(ctx)
    ctx.llm.register('mock', adapter)
    ctx.systemPrompt.register({ name: 'identity', content: '  be terse  ' })
    ctx.systemPrompt.register({ name: 'rules', content: () => undefined })

    const agent = ctx.agents.create({ provider: 'mock', model: 'mock' })
    agent.send('hi')
    await agent.whenIdle()

    expect(adapter.calls[0].system).toBe('be terse')
    await ctx.fiber.dispose()
  })

  it('compacts history to the context-window budget', async () => {
    const adapter = new ScriptedAdapter([text('ok')])
    const ctx = new Context()
    await mountServices(ctx)
    ctx.llm.register('mock', adapter)

    const agent = ctx.agents.create({ provider: 'mock', model: 'mock', contextWindow: 40, maxTokens: 0 })
    agent.session.append('user/message', { turn: 0, message: createUserMessage('x'.repeat(400)) })
    agent.session.append('assistant/message', {
      turn: 0,
      step: 0,
      message: createAssistantMessage([{ type: 'text', text: 'y'.repeat(400) }]),
    })
    agent.send('latest')
    await agent.whenIdle()

    expect(adapter.calls[0].messages.map(message => message.role)).toEqual(['user'])
    expect(adapter.calls[0].messages[0].content).toEqual([{ type: 'text', text: 'latest' }])
    await ctx.fiber.dispose()
  })

  it('retries a model call that failed before producing content', async () => {
    let attempt = 0
    const adapter = new ScriptedAdapter(() => {
      if (attempt++ === 0) throw new Error('transient failure')
      return text('recovered')
    })
    const ctx = new Context()
    await mountServices(ctx)
    ctx.llm.register('mock', adapter)

    const agent = ctx.agents.create({ provider: 'mock', model: 'mock', maxRetries: 2, retryDelayMs: 0 })
    agent.send('hi')
    await agent.whenIdle()

    expect(adapter.calls).toHaveLength(2)
    const last = agent.session.deriveMessages().at(-1)
    expect(last?.content).toEqual([{ type: 'text', text: 'recovered' }])
    await ctx.fiber.dispose()
  })

  it('persists and resumes a session from disk', async () => {
    const dir = tempDir()

    const first = new ScriptedAdapter([text('first answer')])
    const ctx = new Context()
    await mountServices(ctx, { sessions: { dir } })
    ctx.llm.register('mock', first)
    const agent = ctx.agents.create({ provider: 'mock', model: 'mock', sessionId: 'conv-1' })
    agent.send('first question')
    await agent.whenIdle()
    expect(ctx.sessions.persisted()).toContain('conv-1')
    await ctx.fiber.dispose()

    const second = new ScriptedAdapter([text('second answer')])
    const resumedCtx = new Context()
    await mountServices(resumedCtx, { sessions: { dir } })
    resumedCtx.llm.register('mock', second)
    const resumed = resumedCtx.sessions.open('conv-1')
    expect(resumed.deriveMessages().map(message => message.role)).toEqual(['user', 'assistant'])

    const resumedAgent = resumedCtx.agents.create({ provider: 'mock', model: 'mock', session: resumed })
    resumedAgent.send('second question')
    await resumedAgent.whenIdle()

    expect(second.calls[0].messages.map(message => message.role)).toEqual(['user', 'assistant', 'user'])
    expect(resumed.deriveMessages().map(message => message.role)).toEqual([
      'user', 'assistant', 'user', 'assistant',
    ])
    await resumedCtx.fiber.dispose()
  })

  it('deletes a persisted session log', async () => {
    const dir = tempDir()
    const adapter = new ScriptedAdapter([text('answer')])
    const ctx = new Context()
    await mountServices(ctx, { sessions: { dir } })
    ctx.llm.register('mock', adapter)
    const agent = ctx.agents.create({ provider: 'mock', model: 'mock', sessionId: 'conv-del' })
    agent.send('question')
    await agent.whenIdle()
    await ctx.fiber.dispose()

    const resumedCtx = new Context()
    await mountServices(resumedCtx, { sessions: { dir } })
    expect(resumedCtx.sessions.persisted()).toContain('conv-del')
    resumedCtx.sessions.open('conv-del')
    expect(resumedCtx.sessions.get('conv-del')).toBeDefined()

    expect(resumedCtx.sessions.delete('conv-del')).toBe(true)
    expect(resumedCtx.sessions.get('conv-del')).toBeUndefined()
    expect(resumedCtx.sessions.persisted()).not.toContain('conv-del')
    expect(resumedCtx.sessions.store!.has('conv-del')).toBe(false)
    expect(resumedCtx.sessions.summaries()).toHaveLength(0)
    // Deleting an unknown id is a no-op.
    expect(resumedCtx.sessions.delete('conv-del')).toBe(false)
    await resumedCtx.fiber.dispose()
  })

  it('summarizes only the active branch for resume', () => {
    const events: SessionEvent[] = []
    const push = (type: string, data: unknown, parentId: string | null) => {
      events.push({ id: `e${events.length}`, parentId, seq: events.length, type, data, time: 1000 + events.length })
    }
    const user = (text: string) => ({ message: createUserMessage(text) })
    const assistant = (text: string) => ({
      message: createAssistantMessage([{ type: 'text', text }]),
    })
    push('user/message', user('q1'), null)
    push('assistant/message', assistant('a1'), 'e0')
    push('user/message', user('q2'), 'e1')
    push('assistant/message', assistant('a2'), 'e2')
    // A second branch from the first answer becomes the active leaf.
    push('user/message', user('q3'), 'e1')

    const summary = summarizeSession('branched', events)
    expect(summary.title).toBe('q1')
    expect(summary.preview).toBe('q3')
    expect(summary.messages).toBe(3)
    expect(summary.updatedAt).toBe(events.at(-1)!.time)
  })

  it('summarizes persisted sessions for resume', async () => {
    const dir = tempDir()
    const adapter = new ScriptedAdapter([text('first answer')])
    const ctx = new Context()
    await mountServices(ctx, { sessions: { dir } })
    ctx.llm.register('mock', adapter)
    const agent = ctx.agents.create({ provider: 'mock', model: 'mock', sessionId: 'conv-sum' })
    agent.send('第一个问题')
    await agent.whenIdle()

    const summaries = ctx.sessions.summaries()
    expect(summaries).toHaveLength(1)
    expect(summaries[0].id).toBe('conv-sum')
    expect(summaries[0].title).toBe('第一个问题')
    expect(summaries[0].messages).toBe(2)
    expect(summaries[0].turns).toBe(1)
    expect(summaries[0].updatedAt).toBeGreaterThan(0)
    await ctx.fiber.dispose()
  })
})
