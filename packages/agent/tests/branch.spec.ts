import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from 'cordis'
import {
  collectBranchEntries,
  CompactionService,
  createAssistantMessage,
  createUserMessage,
  mountHarness,
} from '../src/index.js'
import { ScriptedAdapter, mountServices, text } from './helpers.js'

const dirs: string[] = []

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'agent-branch-'))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('session tree', () => {
  it('continues from an assistant message and keeps its answer', async () => {
    const adapter = new ScriptedAdapter([text('a1'), text('a2'), text('a3')])
    const ctx = new Context()
    await mountServices(ctx)
    ctx.llm.register('mock', adapter)
    const agent = ctx.agents.create({ provider: 'mock', model: 'mock' })

    agent.send('q1')
    await agent.whenIdle()
    agent.send('q2')
    await agent.whenIdle()

    const assistant = agent.session.events.find(
      event => event.type === 'assistant/message',
    )!
    const result = await agent.branchFrom(assistant.id)
    expect(result.mode).toBe('continue')
    expect(result.targetId).toBe(assistant.id)
    // q1 and a1 stay in context; q2/a2 are abandoned.
    expect(agent.session.deriveMessages().map(message => message.role)).toEqual(['user', 'assistant'])

    agent.send('q3')
    await agent.whenIdle()
    expect(adapter.calls.at(-1)?.messages.map(message => message.role)).toEqual(['user', 'assistant', 'user'])
    expect(agent.session.deriveMessages().map(message => message.role)).toEqual([
      'user', 'assistant', 'user', 'assistant',
    ])
    await ctx.fiber.dispose()
  })

  it('edits a user message by moving the leaf to its parent', async () => {
    const adapter = new ScriptedAdapter([text('a1'), text('a2')])
    const ctx = new Context()
    await mountServices(ctx)
    ctx.llm.register('mock', adapter)
    const agent = ctx.agents.create({ provider: 'mock', model: 'mock' })

    agent.send('q1')
    await agent.whenIdle()
    agent.send('q2')
    await agent.whenIdle()

    const first = agent.session.branchPoints()[0]
    const result = await agent.branchFrom(first.id, { mode: 'edit' })
    expect(result.mode).toBe('edit')
    expect(result.targetId).toBe(first.parentId)
    expect(result.editorText).toBe('q1')
    expect(agent.session.deriveMessages()).toHaveLength(0)

    // The abandoned branch stays in the append-only log.
    expect(agent.session.events.filter(event => event.type === 'assistant/message')).toHaveLength(2)
    await ctx.fiber.dispose()
  })

  it('collects the abandoned path up to the common ancestor', async () => {
    const adapter = new ScriptedAdapter([text('a1'), text('a2')])
    const ctx = new Context()
    await mountServices(ctx)
    ctx.llm.register('mock', adapter)
    const agent = ctx.agents.create({ provider: 'mock', model: 'mock' })

    agent.send('q1')
    await agent.whenIdle()
    agent.send('q2')
    await agent.whenIdle()

    const second = agent.session.branchPoints()[1]
    const { entries } = collectBranchEntries(agent.session, agent.session.leafId, second.parentId)
    const messageTypes = entries
      .filter(event => event.type === 'user/message' || event.type === 'assistant/message')
      .map(event => event.type)
    expect(messageTypes).toEqual(['user/message', 'assistant/message'])
    expect(agent.session.deriveMessages(second.parentId).map(message => message.role)).toEqual(['user', 'assistant'])
    await ctx.fiber.dispose()
  })

  it('keeps a whole tool exchange when continuing from its assistant message', async () => {
    const ctx = new Context()
    await mountServices(ctx)
    const agent = ctx.agents.create({ provider: 'mock', model: 'mock' })

    agent.session.append('user/message', { turn: 0, message: createUserMessage('run it') })
    const assistant = agent.session.append('assistant/message', {
      turn: 0,
      step: 0,
      message: createAssistantMessage([
        { type: 'tool-call', id: 'call-1', name: 'echo', arguments: '{}' },
      ]),
    })
    const toolResult = agent.session.append('tool/result', {
      turn: 0,
      step: 0,
      message: {
        id: 'tool-1',
        role: 'tool',
        content: [{ type: 'tool-result', id: 'call-1', name: 'echo', content: 'ok' }],
      },
    })

    const result = await agent.branchFrom(assistant.id)
    expect(result.targetId).toBe(toolResult.id)
    expect(agent.session.deriveMessages().map(message => message.role)).toEqual(['user', 'assistant', 'tool'])
    await ctx.fiber.dispose()
  })

  it('drops a dangling tool call when there is no result', async () => {
    const ctx = new Context()
    await mountServices(ctx)
    const agent = ctx.agents.create({ provider: 'mock', model: 'mock' })

    agent.session.append('user/message', { turn: 0, message: createUserMessage('run it') })
    const assistant = agent.session.append('assistant/message', {
      turn: 0,
      step: 0,
      message: createAssistantMessage([
        { type: 'tool-call', id: 'call-1', name: 'echo', arguments: '{}' },
      ]),
    })

    const result = await agent.branchFrom(assistant.id)
    expect(result.targetId).toBe(assistant.id)
    // The lone tool call has no result on this branch, so it is dropped.
    expect(agent.session.deriveMessages()).toHaveLength(1)
    await ctx.fiber.dispose()
  })
})

describe('branch summarization', () => {
  it('appends a branch summary at the navigation target', async () => {
    const adapter = new ScriptedAdapter([text('## Goal\nExplore the branch')])
    const ctx = new Context()
    await mountServices(ctx)
    await ctx.plugin(CompactionService, { reserveTokens: 100 })
    ctx.llm.register('mock', adapter)
    const agent = ctx.agents.create({ provider: 'mock', model: 'mock', contextWindow: 1000 })

    agent.session.append('user/message', { turn: 0, message: createUserMessage('q1') })
    agent.session.append('assistant/message', {
      turn: 0,
      step: 0,
      message: createAssistantMessage([{ type: 'text', text: 'a1' }]),
    })
    agent.session.append('user/message', { turn: 1, message: createUserMessage('q2') })
    agent.session.append('assistant/message', {
      turn: 1,
      step: 0,
      message: createAssistantMessage([{ type: 'text', text: 'a2' }]),
    })

    const firstAssistant = agent.session.events.find(event => event.type === 'assistant/message')!
    const oldLeaf = agent.session.leafId
    const result = await agent.branchFrom(firstAssistant.id, { summarize: true })
    expect(result.targetId).toBe(firstAssistant.id)
    expect(result.summary?.summary).toContain('Explore the branch')

    expect(adapter.calls[0].system).toContain('context summarization assistant')
    expect(adapter.calls[0].messages[0].content).toEqual([
      { type: 'text', text: expect.stringContaining('structured summary of this conversation branch') },
    ])

    const summaries = agent.session.events.filter(event => event.type === 'branch_summary')
    expect(summaries).toHaveLength(1)
    expect(summaries[0].data.fromId).toBe(oldLeaf)
    // The kept path is q1 + a1, plus the branch summary at the new leaf.
    expect(agent.session.deriveMessages().map(message => message.role)).toEqual(['user', 'assistant', 'user'])
    await ctx.fiber.dispose()
  })

  it('moves the leaf without a summary when summarization fails', async () => {
    const adapter = new ScriptedAdapter(() => {
      throw new Error('summarizer down')
    })
    const ctx = new Context()
    await mountServices(ctx)
    await ctx.plugin(CompactionService, { reserveTokens: 100 })
    ctx.llm.register('mock', adapter)
    const agent = ctx.agents.create({ provider: 'mock', model: 'mock', contextWindow: 1000 })

    agent.session.append('user/message', { turn: 0, message: createUserMessage('q1') })
    agent.session.append('assistant/message', {
      turn: 0,
      step: 0,
      message: createAssistantMessage([{ type: 'text', text: 'a1' }]),
    })

    const failed = new Promise<unknown>(resolve => ctx.on('agent/branch-failed', (_agent, error) => resolve(error)))
    const first = agent.session.branchPoints()[0]
    const result = await agent.branchFrom(first.id, { summarize: true })
    expect(await failed).toBeInstanceOf(Error)
    expect(result.summary).toBeUndefined()
    expect(result.targetId).toBe(first.id)
    expect(agent.session.events.some(event => event.type === 'branch_summary')).toBe(false)
    await ctx.fiber.dispose()
  })
})

describe('branch persistence', () => {
  it('restores the active leaf and tree after a reload', async () => {
    const dir = tempDir()

    const first = new ScriptedAdapter([text('a1'), text('a2'), text('a3')])
    const ctx = new Context()
    await mountHarness(ctx, { sessions: { dir }, settings: {} })
    ctx.llm.register('mock', first)
    const agent = ctx.agents.create({ provider: 'mock', model: 'mock', sessionId: 'tree-1' })
    agent.send('q1')
    await agent.whenIdle()
    agent.send('q2')
    await agent.whenIdle()

    const firstAssistant = agent.session.events.find(event => event.type === 'assistant/message')!
    await agent.branchFrom(firstAssistant.id)
    // A branch marker already establishes the new leaf durably; this also
    // exercises a following message on that branch.
    agent.send('q3')
    await agent.whenIdle()
    const expectedLeaf = agent.session.leafId
    await ctx.fiber.dispose()

    const resumedCtx = new Context()
    await mountHarness(resumedCtx, { sessions: { dir }, settings: {} })
    const resumed = resumedCtx.sessions.open('tree-1')
    expect(resumed.leafId).toBe(expectedLeaf)
    expect(resumed.deriveMessages().map(message => message.role)).toEqual([
      'user', 'assistant', 'user', 'assistant',
    ])
    // All entries, including the abandoned branch, survive the round trip.
    expect(resumed.events.filter(event => event.type === 'assistant/message')).toHaveLength(3)
    await resumedCtx.fiber.dispose()
  })

  it('persists a branch even before the next message', async () => {
    const dir = tempDir()

    const first = new ScriptedAdapter([text('a1')])
    const ctx = new Context()
    await mountHarness(ctx, { sessions: { dir }, settings: {}, codingPrompt: false })
    ctx.llm.register('mock', first)
    const agent = ctx.agents.create({ provider: 'mock', model: 'mock', sessionId: 'tree-leaf' })
    agent.send('q1')
    await agent.whenIdle()

    const assistant = agent.session.events.find(event => event.type === 'assistant/message')!
    await agent.branchFrom(assistant.id)
    const expectedLeaf = agent.session.leafId
    await ctx.fiber.dispose()

    const resumedCtx = new Context()
    await mountHarness(resumedCtx, { sessions: { dir }, settings: {}, codingPrompt: false })
    const resumed = resumedCtx.sessions.open('tree-leaf')
    expect(resumed.leafId).toBe(expectedLeaf)
    expect(resumed.deriveMessages().map(message => message.role)).toEqual(['user', 'assistant'])
    await resumedCtx.fiber.dispose()
  })

  it('omits a context_edit target from the model projection', async () => {
    const ctx = new Context()
    await mountServices(ctx)
    const agent = ctx.agents.create({ provider: 'mock', model: 'mock' })

    agent.session.append('user/message', { turn: 0, message: createUserMessage('q1') })
    const assistant = agent.session.append('assistant/message', {
      turn: 0,
      step: 0,
      message: createAssistantMessage([{ type: 'text', text: 'failed attempt' }]),
      usage: { inputTokens: 10, outputTokens: 5 },
    })
    agent.session.append('context_edit', { targetId: assistant.id, replacement: null })

    expect(agent.session.deriveMessages().map(message => message.role)).toEqual(['user'])
    expect(agent.session.lastUsage()).toBeUndefined()
    await ctx.fiber.dispose()
  })
})
