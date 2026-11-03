import { describe, expect, it } from 'vitest'
import { Context } from 'cordis'
import {
  type GenerateOptions,
  LlmError,
  type LlmAdapter,
  type StreamChunk,
} from '../src/index.js'
import { ScriptedAdapter, mountServices, text } from './helpers.js'

const maxTokensChunks: StreamChunk[] = [
  { type: 'text-delta', index: 0, text: 'partial answer' },
  { type: 'finish', reason: 'max-tokens' },
]

async function setup(adapter: LlmAdapter) {
  const ctx = new Context()
  await mountServices(ctx)
  ctx.llm.register('mock', adapter)
  return ctx
}

describe('reliability', () => {
  it('does not retry a 401 auth failure', async () => {
    const adapter = new ScriptedAdapter(() => {
      throw new LlmError('bad key', 'PROVIDER_HTTP', { status: 401 })
    })
    const ctx = await setup(adapter)
    const agent = ctx.agents.create({
      provider: 'mock',
      model: 'mock',
      maxRetries: 2,
      retryDelayMs: 0,
    })

    agent.send('hi')
    await agent.whenIdle()

    expect(adapter.calls).toHaveLength(1)
    expect(agent.session.events.find(event => event.type === 'turn/end')?.data.reason).toBe('error')
    await ctx.fiber.dispose()
  })

  it('retries a 503 failure with backoff', async () => {
    let calls = 0
    const adapter = new ScriptedAdapter(() => {
      calls += 1
      if (calls <= 2) throw new LlmError('temporarily down', 'PROVIDER_HTTP', { status: 503 })
      return text('recovered')
    })
    const ctx = await setup(adapter)
    const agent = ctx.agents.create({
      provider: 'mock',
      model: 'mock',
      maxRetries: 2,
      retryDelayMs: 0,
    })

    agent.send('hi')
    await agent.whenIdle()

    expect(adapter.calls).toHaveLength(3)
    expect(agent.session.deriveMessages().at(-1)?.content).toEqual([
      { type: 'text', text: 'recovered' },
    ])
    await ctx.fiber.dispose()
  })

  it('recovers from a length stop once, omitting the failed attempt', async () => {
    const adapter = new ScriptedAdapter([maxTokensChunks, text('complete answer')])
    const ctx = await setup(adapter)
    const reasons: string[] = []
    ctx.on('agent/overflow-recovery', (_agent, reason) => reasons.push(reason))
    const agent = ctx.agents.create({
      provider: 'mock',
      model: 'mock',
      maxRetries: 0,
      contextWindow: 10_000,
    })

    agent.send('hi')
    await agent.whenIdle()

    expect(adapter.calls).toHaveLength(2)
    expect(reasons).toEqual(['length'])
    const messages = agent.session.deriveMessages()
    expect(messages.map(message => message.role)).toEqual(['user', 'assistant'])
    expect(messages[1].content).toEqual([{ type: 'text', text: 'complete answer' }])
    expect(agent.session.events.some(event => event.type === 'context_edit')).toBe(true)
    await ctx.fiber.dispose()
  })

  it('recovers from a context-overflow HTTP error once', async () => {
    const adapter = new ScriptedAdapter((call) => {
      if (call === 0) {
        throw new LlmError(
          "This model's maximum context length is 1000 tokens",
          'PROVIDER_HTTP',
          { status: 400 },
        )
      }
      return text('fits now')
    })
    const ctx = await setup(adapter)
    const reasons: string[] = []
    ctx.on('agent/overflow-recovery', (_agent, reason) => reasons.push(reason))
    const agent = ctx.agents.create({
      provider: 'mock',
      model: 'mock',
      maxRetries: 0,
      contextWindow: 1000,
    })

    agent.send('hi')
    await agent.whenIdle()

    expect(adapter.calls).toHaveLength(2)
    expect(reasons).toEqual(['context'])
    expect(agent.session.deriveMessages().at(-1)?.content).toEqual([
      { type: 'text', text: 'fits now' },
    ])
    await ctx.fiber.dispose()
  })

  it('times out a request and ends the turn', async () => {
    const adapter: LlmAdapter = {
      // Deliberately ignores the abort signal; the driver must still time out.
      async *stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
        await new Promise<never>(() => {})
      },
    }
    const ctx = await setup(adapter)
    const agent = ctx.agents.create({
      provider: 'mock',
      model: 'mock',
      maxRetries: 0,
      requestTimeoutMs: 20,
    })

    const started = Date.now()
    agent.send('hi')
    await agent.whenIdle()

    expect(Date.now() - started).toBeLessThan(2_000)
    expect(agent.session.events.find(event => event.type === 'turn/end')?.data.reason).toBe('error')
    await ctx.fiber.dispose()
  })
})
