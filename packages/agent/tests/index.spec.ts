import { describe, expect, it } from 'vitest'
import { Context } from 'cordis'
import {
  AgentService,
  LlmService,
  SessionService,
  ToolsService,
  type GenerateOptions,
  type LlmAdapter,
  type StreamChunk,
} from '../src/index.js'

class ScriptedAdapter implements LlmAdapter {
  readonly calls: GenerateOptions[] = []

  constructor(private readonly script: StreamChunk[][]) {}

  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const chunks = this.script[this.calls.length]
    this.calls.push(options)
    if (!chunks) throw new Error(`unexpected model call #${this.calls.length}`)
    for (const chunk of chunks) {
      await Promise.resolve()
      yield chunk
    }
  }
}

function text(content: string): StreamChunk[] {
  return [{ type: 'text-delta', index: 0, text: content }, { type: 'finish', reason: 'stop' }]
}

function toolCall(id: string, name: string, args: unknown): StreamChunk[] {
  return [
    { type: 'tool-call-delta', index: 0, id, name, argumentsDelta: JSON.stringify(args) },
    { type: 'finish', reason: 'tool-calls' },
  ]
}

async function setup(adapter: LlmAdapter) {
  const ctx = new Context()
  await ctx.plugin(LlmService)
  await ctx.plugin(ToolsService)
  await ctx.plugin(SessionService)
  await ctx.plugin(AgentService)
  ctx.llm.register('mock', adapter)
  return ctx
}

describe('agent loop', () => {
  it('runs a single text turn', async () => {
    const adapter = new ScriptedAdapter([text('hello')])
    const ctx = await setup(adapter)
    const agent = ctx.agents.create({ provider: 'mock', model: 'mock' })

    agent.send('hi')
    await agent.whenIdle()

    const messages = agent.session.deriveMessages()
    expect(messages.map(message => message.role)).toEqual(['user', 'assistant'])
    expect(messages[1].content).toEqual([{ type: 'text', text: 'hello' }])
    expect(adapter.calls).toHaveLength(1)
    expect(adapter.calls[0].messages.map(message => message.role)).toEqual(['user'])

    const types = agent.session.events.map(event => event.type)
    expect(types).toEqual(['turn/start', 'user/message', 'step/start', 'assistant/message', 'step/end', 'turn/end'])
    await ctx.fiber.dispose()
  })

  it('handles multiple sequential turns on one agent', async () => {
    const adapter = new ScriptedAdapter([text('a1'), text('a2')])
    const ctx = await setup(adapter)
    const agent = ctx.agents.create({ provider: 'mock', model: 'mock' })

    agent.send('q1')
    await agent.whenIdle()
    agent.send('q2')
    await agent.whenIdle()

    expect(agent.turns).toBe(2)
    expect(adapter.calls).toHaveLength(2)
    expect(agent.session.deriveMessages().map(message => message.role)).toEqual([
      'user', 'assistant', 'user', 'assistant',
    ])
    expect(adapter.calls[1].messages.map(message => message.role)).toEqual(['user', 'assistant', 'user'])
    await ctx.fiber.dispose()
  })

  it('surfaces a terminal model failure as agent/error and an errored turn', async () => {
    const adapter: LlmAdapter = {
      // eslint-disable-next-line require-yield
      async *stream(): AsyncIterable<StreamChunk> {
        throw new Error('boom')
      },
    }
    const ctx = await setup(adapter)
    const agent = ctx.agents.create({ provider: 'mock', model: 'mock', maxRetries: 0 })
    const errors: unknown[] = []
    ctx.on('agent/error', (_agent, error) => errors.push(error))

    agent.send('hi')
    await agent.whenIdle()

    expect(errors).toHaveLength(1)
    const turnEnd = agent.session.events.find(event => event.type === 'turn/end')
    expect(turnEnd?.data.reason).toBe('error')
    await ctx.fiber.dispose()
  })

  it('executes tool calls and continues the step', async () => {
    const adapter = new ScriptedAdapter([
      toolCall('call-1', 'echo', { text: 'ping' }),
      text('done'),
    ])
    const ctx = await setup(adapter)
    ctx.tools.register({
      name: 'echo',
      description: 'Echo text',
      parameters: { type: 'object', properties: { text: { type: 'string' } } },
      execute: args => ({ content: `echo:${(args as { text: string }).text}` }),
    })
    const agent = ctx.agents.create({ provider: 'mock', model: 'mock' })

    agent.send('use the tool')
    await agent.whenIdle()

    const messages = agent.session.deriveMessages()
    expect(messages.map(message => message.role)).toEqual(['user', 'assistant', 'tool', 'assistant'])
    expect(messages[2].content).toEqual([
      { type: 'tool-result', id: 'call-1', name: 'echo', content: 'echo:ping' },
    ])
    expect(messages[3].content).toEqual([{ type: 'text', text: 'done' }])
    expect(adapter.calls).toHaveLength(2)
    // tools are declared on every request
    expect(adapter.calls[0].tools?.map(tool => tool.name)).toEqual(['echo'])
    await ctx.fiber.dispose()
  })

  it('claims steering at the next step boundary', async () => {
    const adapter = new ScriptedAdapter([
      toolCall('call-1', 'steer', {}),
      text('after steer'),
    ])
    const ctx = await setup(adapter)
    ctx.tools.register({
      name: 'steer',
      description: 'Steer the agent',
      parameters: { type: 'object' },
      execute: (_args, context) => {
        context.agent.steer('keep going')
        return { content: 'ok' }
      },
    })
    const agent = ctx.agents.create({ provider: 'mock', model: 'mock' })

    agent.send('start')
    await agent.whenIdle()

    const messages = agent.session.deriveMessages()
    expect(messages.map(message => message.role)).toEqual(['user', 'assistant', 'tool', 'user', 'assistant'])
    expect(messages[3].content).toEqual([{ type: 'text', text: 'keep going' }])
    expect(adapter.calls).toHaveLength(2)
    await ctx.fiber.dispose()
  })

  it('runs parallel-safe tools concurrently and commits in model order', async () => {
    const adapter = new ScriptedAdapter([
      [
        { type: 'tool-call-delta', index: 0, id: 'a', name: 'slow', argumentsDelta: '{}' },
        { type: 'tool-call-delta', index: 1, id: 'b', name: 'fast', argumentsDelta: '{}' },
        { type: 'finish', reason: 'tool-calls' },
      ],
      text('ok'),
    ])
    const ctx = await setup(adapter)
    const order: string[] = []
    ctx.tools.register({
      name: 'slow',
      description: '',
      parameters: { type: 'object' },
      parallel: true,
      execute: async () => {
        await new Promise(resolve => setTimeout(resolve, 20))
        order.push('slow')
        return { content: 'slow' }
      },
    })
    ctx.tools.register({
      name: 'fast',
      description: '',
      parameters: { type: 'object' },
      parallel: true,
      execute: async () => {
        order.push('fast')
        return { content: 'fast' }
      },
    })
    const agent = ctx.agents.create({ provider: 'mock', model: 'mock' })

    agent.send('go')
    await agent.whenIdle()

    expect(order).toEqual(['fast', 'slow'])
    const toolResults = agent.session.deriveMessages().filter(message => message.role === 'tool')
    expect(toolResults.map(message => message.content[0])).toEqual([
      { type: 'tool-result', id: 'a', name: 'slow', content: 'slow' },
      { type: 'tool-result', id: 'b', name: 'fast', content: 'fast' },
    ])
    await ctx.fiber.dispose()
  })

  it('reports cancellation with an aborted turn', async () => {
    const adapter: LlmAdapter = {
      async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
        await new Promise((_resolve, reject) => {
          options.signal?.addEventListener('abort', () => reject(new Error('aborted')))
        })
        yield { type: 'finish', reason: 'stop' }
      },
    }
    const ctx = await setup(adapter)
    const agent = ctx.agents.create({ provider: 'mock', model: 'mock' })

    agent.send('hang')
    await new Promise(resolve => setTimeout(resolve, 5))
    agent.cancel()
    await agent.whenIdle()

    const turnEnd = agent.session.events.find(event => event.type === 'turn/end')
    expect(turnEnd?.data.reason).toBe('aborted')
    await ctx.fiber.dispose()
  })

  it('lets plugins intercept the request and tool dispatch', async () => {
    const adapter = new ScriptedAdapter([toolCall('call-1', 'echo', {}), text('done')])
    const ctx = await setup(adapter)
    ctx.tools.register({
      name: 'echo',
      description: '',
      parameters: { type: 'object' },
      execute: () => ({ content: 'original' }),
    })
    ctx.on('agent/request', (agent, options, next) => {
      options.system = 'you are a test'
      return next()
    })
    ctx.on('tools/pre-execute', (input) => {
      if (input.name === 'echo') return { content: 'intercepted' }
    })
    const agent = ctx.agents.create({ provider: 'mock', model: 'mock' })

    agent.send('go')
    await agent.whenIdle()

    expect(adapter.calls[0].system).toBe('you are a test')
    const toolResult = agent.session.deriveMessages().find(message => message.role === 'tool')
    expect(toolResult?.content).toEqual([
      { type: 'tool-result', id: 'call-1', name: 'echo', content: 'intercepted' },
    ])
    await ctx.fiber.dispose()
  })

  it('emits assistant stream frames and lifecycle events', async () => {
    const adapter = new ScriptedAdapter([text('hello')])
    const ctx = await setup(adapter)
    const agent = ctx.agents.create({ provider: 'mock', model: 'mock' })
    const frames: string[] = []
    const lifecycle: string[] = []
    ctx.on('agent/assistant-stream', (_agent, frame) => frames.push(frame.type))
    ctx.on('agent/turn-start', () => lifecycle.push('turn-start'))
    ctx.on('agent/step-start', () => lifecycle.push('step-start'))
    ctx.on('agent/step-end', () => lifecycle.push('step-end'))
    ctx.on('agent/turn-end', () => lifecycle.push('turn-end'))

    agent.send('hi')
    await agent.whenIdle()

    expect(frames).toEqual(['start', 'chunk', 'chunk', 'end'])
    expect(lifecycle).toEqual(['turn-start', 'step-start', 'step-end', 'turn-end'])
    await ctx.fiber.dispose()
  })
})
