import { describe, expect, it } from 'vitest'
import { Context } from 'cordis'
import type { StreamChunk } from '../src/index.js'
import { ScriptedAdapter, mountServices } from './helpers.js'

function withUsage(text: string, input: number, output: number): StreamChunk[] {
  return [
    { type: 'text-delta', index: 0, text },
    { type: 'usage', usage: { inputTokens: input, outputTokens: output, totalTokens: input + output } },
    { type: 'finish', reason: 'stop' },
  ]
}

describe('usage and budgets', () => {
  it('tracks cumulative usage, calls, and optional cost', async () => {
    const ctx = new Context()
    await mountServices(ctx)
    const adapter = new ScriptedAdapter([withUsage('ok', 100, 50)])
    ctx.llm.register('mock', adapter)
    const agent = ctx.agents.create({
      provider: 'mock',
      model: 'mock',
      pricing: { inputPerMillion: 2, outputPerMillion: 4 },
    })

    agent.send('hi')
    await agent.whenIdle()

    const stats = agent.stats
    expect(stats.turns).toBe(1)
    expect(stats.modelCalls).toBe(1)
    expect(stats.usage.inputTokens).toBe(100)
    expect(stats.usage.outputTokens).toBe(50)
    expect(stats.usage.totalTokens).toBe(150)
    expect(stats.usage.cost).toBeCloseTo(0.0004, 8)
    await ctx.fiber.dispose()
  })

  it('stops a turn before executing tools when the budget is crossed', async () => {
    const ctx = new Context()
    await mountServices(ctx)
    let toolRuns = 0
    ctx.tools.register({
      name: 'echo',
      description: 'echo',
      parameters: { type: 'object' },
      execute: () => {
        toolRuns += 1
        return { content: 'ok' }
      },
    })
    const adapter = new ScriptedAdapter([[
      { type: 'tool-call-delta', index: 0, id: 'c1', name: 'echo', argumentsDelta: '{}' },
      { type: 'usage', usage: { inputTokens: 80, outputTokens: 20, totalTokens: 100 } },
      { type: 'finish', reason: 'tool-calls' },
    ]])
    ctx.llm.register('mock', adapter)
    const agent = ctx.agents.create({
      provider: 'mock',
      model: 'mock',
      maxTurnTokens: 50,
    })

    agent.send('do it')
    await agent.whenIdle()

    expect(adapter.calls).toHaveLength(1)
    expect(toolRuns).toBe(0)
    expect(agent.stats.usage.totalTokens).toBe(100)
    expect(agent.session.events.find(event => event.type === 'turn/end')?.data.reason).toBe('budget')
    await ctx.fiber.dispose()
  })
})
