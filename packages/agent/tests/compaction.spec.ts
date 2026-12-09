import { describe, expect, it } from 'vitest'
import { Context } from 'cordis'
import {
  CompactionService,
  compactMessages,
  computeFileLists,
  createAssistantMessage,
  createFileOps,
  createToolResultMessage,
  createUserMessage,
  estimateContextTokens,
  estimateMessagesTokens,
  extractFileOpsFromMessages,
  findCutPoint,
  formatFileOperations,
  serializeConversation,
  shouldCompact,
  type Message,
} from '../src/index.js'
import { ScriptedAdapter, mountServices, text } from './helpers.js'

describe('compaction estimation', () => {
  it('falls back to a chars/4 estimate without usage', () => {
    const messages = [
      createUserMessage('x'.repeat(40)),
      createAssistantMessage([{ type: 'text', text: 'y'.repeat(40) }]),
    ]
    const estimate = estimateContextTokens(messages)
    expect(estimate.usageTokens).toBe(0)
    expect(estimate.tokens).toBe(estimateMessagesTokens(messages))
  })

  it('anchors on provider usage and estimates only trailing messages', () => {
    const assistant = createAssistantMessage([{ type: 'text', text: 'y'.repeat(400) }])
    const messages = [createUserMessage('hello'), assistant, createUserMessage('tail')]
    const estimate = estimateContextTokens(messages, { inputTokens: 100, outputTokens: 20 })
    expect(estimate.usageTokens).toBe(120)
    expect(estimate.trailingTokens).toBeGreaterThan(0)
    expect(estimate.tokens).toBe(120 + estimate.trailingTokens)
  })

  it('compares against the window minus the reserve', () => {
    const settings = { enabled: true, reserveTokens: 20, keepRecentTokens: 0 }
    expect(shouldCompact(90, 100, settings)).toBe(true)
    expect(shouldCompact(70, 100, settings)).toBe(false)
    expect(shouldCompact(90, 100, { ...settings, enabled: false })).toBe(false)
  })
})

describe('cut points', () => {
  it('keeps roughly keepRecentTokens of recent history', () => {
    const messages: Message[] = [
      createUserMessage('a'.repeat(400)),
      createAssistantMessage([{ type: 'text', text: 'b'.repeat(400) }]),
      createUserMessage('c'.repeat(400)),
      createAssistantMessage([{ type: 'text', text: 'd'.repeat(400) }]),
      createUserMessage('e'),
    ]
    const cut = findCutPoint(messages, 8)
    expect(cut.firstKeptIndex).toBe(3)
  })

  it('never starts kept history on a tool result', () => {
    const messages: Message[] = [
      createUserMessage('run it'),
      createAssistantMessage([
        { type: 'tool-call', id: 'call-1', name: 'echo', arguments: '{}' },
      ]),
      { id: 'tool-1', role: 'tool', content: [{ type: 'tool-result', id: 'call-1', name: 'echo', content: 'ok' }] },
      createAssistantMessage([{ type: 'text', text: 'done' }]),
    ]
    const cut = findCutPoint(messages, 1)
    expect(messages[cut.firstKeptIndex].role).not.toBe('tool')
  })
})

describe('file tracking', () => {
  it('computes cumulative read and modified file lists', () => {
    const messages = [
      createAssistantMessage([
        { type: 'tool-call', id: 'c1', name: 'read', arguments: JSON.stringify({ path: 'a.ts' }) },
        { type: 'tool-call', id: 'c2', name: 'edit', arguments: JSON.stringify({ path: 'b.ts' }) },
        { type: 'tool-call', id: 'c3', name: 'write', arguments: JSON.stringify({ path: 'c.ts' }) },
      ]),
    ]
    const ops = createFileOps()
    extractFileOpsFromMessages(messages, ops)
    expect(computeFileLists(ops)).toEqual({ readFiles: ['a.ts'], modifiedFiles: ['b.ts', 'c.ts'] })
    expect(formatFileOperations(['a.ts'], ['b.ts'])).toContain('<read-files>')
    expect(formatFileOperations(['a.ts'], ['b.ts'])).toContain('<modified-files>')
  })
})

describe('compaction service', () => {
  it('summarizes older history into a durable checkpoint', async () => {
    const adapter = new ScriptedAdapter([text('## Goal\nShip the feature'), text('final answer')])
    const ctx = new Context()
    await mountServices(ctx)
    await ctx.plugin(CompactionService, { reserveTokens: 100, keepRecentTokens: 8 })
    ctx.llm.register('mock', adapter)

    const agent = ctx.agents.create({ provider: 'mock', model: 'mock', contextWindow: 200, maxTokens: 0 })
    agent.session.append('user/message', { turn: 0, message: createUserMessage('a'.repeat(200)) })
    agent.session.append('assistant/message', {
      turn: 0,
      step: 0,
      message: createAssistantMessage([{ type: 'text', text: 'b'.repeat(200) }]),
    })
    agent.session.append('user/message', { turn: 0, message: createUserMessage('c'.repeat(200)) })
    agent.session.append('assistant/message', {
      turn: 0,
      step: 0,
      message: createAssistantMessage([{ type: 'text', text: 'd'.repeat(200) }]),
    })

    agent.send('latest')
    await agent.whenIdle()

    expect(adapter.calls).toHaveLength(2)
    expect(adapter.calls[0].system).toContain('context summarization assistant')
    expect(adapter.calls[1].messages[0].content).toEqual([
      { type: 'text', text: expect.stringContaining('compacted into the following summary') },
    ])

    const checkpoints = agent.session.events.filter(event => event.type === 'compaction')
    expect(checkpoints).toHaveLength(1)
    expect(checkpoints[0].data.summary).toContain('## Goal')

    const projected = agent.session.deriveMessages()
    expect(projected[0].id.startsWith('compaction')).toBe(true)
    expect(projected.at(-1)?.content).toEqual([{ type: 'text', text: 'final answer' }])
    await ctx.fiber.dispose()
  })

  it('projects only the summary and kept messages after a checkpoint', async () => {
    const ctx = new Context()
    await mountServices(ctx)
    const agent = ctx.agents.create({ provider: 'mock', model: 'mock' })

    agent.session.append('user/message', { turn: 0, message: createUserMessage('old question') })
    agent.session.append('assistant/message', {
      turn: 0,
      step: 0,
      message: createAssistantMessage([{ type: 'text', text: 'old answer' }]),
    })
    const kept = createUserMessage('kept question')
    agent.session.append('user/message', { turn: 0, message: kept })
    agent.session.append('compaction', {
      summary: 'OLD SUMMARY',
      firstKeptMessageId: kept.id,
      tokensBefore: 42,
      readFiles: [],
      modifiedFiles: [],
    })

    const projected = agent.session.deriveMessages()
    expect(projected).toHaveLength(2)
    expect(projected[0].content[0]).toMatchObject({ type: 'text' })
    expect((projected[0].content[0] as { text: string }).text).toContain('OLD SUMMARY')
    expect(projected[1].id).toBe(kept.id)
    await ctx.fiber.dispose()
  })

  it('never drops all messages when a single tool-result batch exceeds budget, and prunes tool outputs instead', () => {
    const user = createUserMessage('Audit all files')
    const assistant = createAssistantMessage([
      { type: 'tool-call', id: 'c1', name: 'read', arguments: '{"path":"a.mjs"}' },
      { type: 'tool-call', id: 'c2', name: 'read', arguments: '{"path":"b.mjs"}' },
    ])
    const t1 = createToolResultMessage('c1', 'read', { content: 'HEADER_A\n' + 'x'.repeat(4000) + '\nTAIL_A' })
    const t2 = createToolResultMessage('c2', 'read', { content: 'HEADER_B\n' + 'y'.repeat(4000) + '\nTAIL_B' })

    const compacted = compactMessages([user, assistant, t1, t2], 600)
    expect(compacted.length).toBe(4)
    expect(compacted[0].role).toBe('user')
    expect(compacted[1].role).toBe('assistant')
    const content1 = (compacted[2].content[0] as { content: string }).content
    expect(content1).toContain('HEADER_A')
    expect(content1).toContain('TAIL_A')
    expect(content1).toContain('truncated to fit context budget')
  })

  it('includes tool-result content in serialized conversation for summarization', () => {
    const serialized = serializeConversation([
      createUserMessage('check tag'),
      createToolResultMessage('c1', 'read', { content: 'AUDIT_TAG: AUTH-719' }),
    ])
    expect(serialized).toContain('AUDIT_TAG: AUTH-719')
  })
})
