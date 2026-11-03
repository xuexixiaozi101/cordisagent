import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from 'cordis'
import {
  mountHarness,
  OpenAIAdapter,
} from '../src/index.js'
import { sseResponse } from './helpers.js'

const dirs: string[] = []

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'agent-e2e-'))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('end-to-end SSE fixture', () => {
  it('drives a streaming tool call and a final answer through agent loop', async () => {
    const dir = tempDir()
    writeFileSync(join(dir, 'AGENTS.md'), 'Fixture rule: echo exactly once.')
    const bodies: Array<Record<string, any>> = []
    let requestCount = 0

    const ctx = new Context()
    await mountHarness(ctx, {
      settings: {
        dir: '/nonexistent',
        model: { provider: 'deepseek', model: 'deepseek-chat' },
        auth: { deepseek: 'sk-test' },
      },
      sessions: { dir },
      codingPrompt: { cwd: dir },
    })

    ctx.llm.register('deepseek', new OpenAIAdapter({
      baseURL: 'https://example.test/v1',
      apiKey: 'sk-test',
      fetch: async (_url, init) => {
        requestCount += 1
        bodies.push(JSON.parse(String(init?.body)) as Record<string, any>)
        if (requestCount === 1) {
          return sseResponse([
            JSON.stringify({
              choices: [{
                delta: {
                  tool_calls: [{
                    index: 0,
                    id: 'call-1',
                    function: { name: 'echo', arguments: '{"text":"hi"}' },
                  }],
                },
              }],
            }),
            JSON.stringify({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] }),
          ])
        }
        return sseResponse([
          JSON.stringify({ choices: [{ delta: { content: 'done' } }] }),
          JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] }),
        ])
      },
    }))

    ctx.tools.register({
      name: 'echo',
      description: 'Echo text',
      parameters: { type: 'object', properties: { text: { type: 'string' } } },
      execute: args => ({ content: `echo:${(args as { text: string }).text}` }),
    })

    const agent = ctx.agents.create({})
    agent.send('echo hi')
    await agent.whenIdle()

    expect(requestCount).toBe(2)
    expect(bodies[0].tools[0].function.name).toBe('echo')
    expect(bodies[0].messages[0].role).toBe('system')
    expect(bodies[0].messages[0].content).toContain('You are a coding agent')
    expect(bodies[0].messages[0].content).toContain('Fixture rule: echo exactly once.')

    const messages = agent.session.deriveMessages()
    expect(messages.map(message => message.role)).toEqual(['user', 'assistant', 'tool', 'assistant'])
    expect(messages[2].content).toEqual([
      { type: 'tool-result', id: 'call-1', name: 'echo', content: 'echo:hi' },
    ])
    expect(messages[3].content).toEqual([{ type: 'text', text: 'done' }])
    await ctx.fiber.dispose()
  })
})
