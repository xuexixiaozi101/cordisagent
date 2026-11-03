import { describe, expect, it } from 'vitest'
import { Context } from 'cordis'
import {
  LlmService,
  OpenAIAdapter,
  OpenAIAdapterPlugin,
  SettingsService,
  createUserMessage,
  type GenerateOptions,
} from '../src/index.js'
import { collect, sseResponse } from './helpers.js'

function request(overrides: Partial<GenerateOptions> = {}): GenerateOptions {
  return { provider: 'test', model: 'test-model', messages: [createUserMessage('hi')], ...overrides }
}

describe('openai adapter', () => {
  it('maps text, tool calls, usage, and finish reasons', async () => {
    const payloads = [
      JSON.stringify({ choices: [{ delta: { content: 'Hel' } }] }),
      JSON.stringify({ choices: [{ delta: { content: 'lo' } }] }),
      JSON.stringify({
        choices: [{
          delta: { tool_calls: [{ index: 0, id: 'call-1', function: { name: 'get_time', arguments: '{}' } }] },
        }],
      }),
      JSON.stringify({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] }),
      JSON.stringify({ usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }, choices: [] }),
    ]
    const adapter = new OpenAIAdapter({
      baseURL: 'https://example.test/v1',
      fetch: async () => sseResponse(payloads),
    })

    const chunks = await collect(adapter.stream(request()))
    expect(chunks).toEqual([
      { type: 'text-delta', index: 0, text: 'Hel' },
      { type: 'text-delta', index: 0, text: 'lo' },
      { type: 'tool-call-delta', index: 2, id: 'call-1', name: 'get_time', argumentsDelta: '{}' },
      { type: 'usage', usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } },
      { type: 'finish', reason: 'tool-calls' },
    ])
  })

  it('builds an OpenAI-shaped request body', async () => {
    let captured: { url: string; init: RequestInit } | undefined
    const adapter = new OpenAIAdapter({
      baseURL: 'https://example.test/v1/',
      apiKey: 'sk-test',
      fetch: async (url, init) => {
        captured = { url: String(url), init: init! }
        return sseResponse([JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })])
      },
    })

    await collect(adapter.stream(request({
      system: 'be nice',
      temperature: 0.5,
      maxTokens: 128,
      tools: [{ name: 'get_time', description: 'time', parameters: { type: 'object' } }],
    })))

    expect(captured?.url).toBe('https://example.test/v1/chat/completions')
    expect((captured?.init.headers as Record<string, string>).authorization).toBe('Bearer sk-test')
    const body = JSON.parse(String(captured?.init.body))
    expect(body.model).toBe('test-model')
    expect(body.messages[0]).toEqual({ role: 'system', content: 'be nice' })
    expect(body.messages[1]).toEqual({ role: 'user', content: 'hi' })
    expect(body.temperature).toBe(0.5)
    expect(body.max_tokens).toBe(128)
    expect(body.tools[0].function.name).toBe('get_time')
  })

  it('surfaces HTTP failures as LlmError', async () => {
    const adapter = new OpenAIAdapter({
      fetch: async () => new Response('bad key', { status: 401 }),
    })
    await expect(collect(adapter.stream(request()))).rejects.toThrow(/HTTP 401/)
  })

  it('registers from settings and resolves credentials', async () => {
    let capturedURL: string | undefined
    let capturedAuth: string | undefined
    const ctx = new Context()
    await ctx.plugin(LlmService)
    await ctx.plugin(SettingsService, {
      dir: '/nonexistent',
      model: { provider: 'deepseek', model: 'deepseek-chat', baseURL: 'https://api.deepseek.test/v1' },
      auth: { deepseek: 'sk-live' },
    })
    await ctx.plugin(OpenAIAdapterPlugin, {
      fetch: async (url, init) => {
        capturedURL = String(url)
        capturedAuth = (init?.headers as Record<string, string>).authorization
        return sseResponse([JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })])
      },
    })

    expect(ctx.llm.has('deepseek')).toBe(true)
    await collect(ctx.llm.stream({ provider: 'deepseek', model: 'deepseek-chat', messages: [createUserMessage('hi')] }))
    expect(capturedURL).toBe('https://api.deepseek.test/v1/chat/completions')
    expect(capturedAuth).toBe('Bearer sk-live')
    await ctx.fiber.dispose()
  })
})
