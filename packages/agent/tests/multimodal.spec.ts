import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from 'cordis'
import {
  IMAGE_TOKEN_ESTIMATE,
  OpenAIAdapter,
  OpenAIAdapterPlugin,
  ToolsService,
  builtinTools,
  createAssistantMessage,
  createImageBlock,
  createToolResultMessage,
  createUserMessage,
  estimateMessageTokens,
  exportSessionMarkdown,
  mountHarness,
  serializeConversation,
  type GenerateOptions,
} from '../src/index.js'
import { collect, sseResponse } from './helpers.js'

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d])
const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])
const GIF_BYTES = Buffer.from('GIF89a\x01\x00\x01\x00', 'binary')
const WEBP_BYTES = Buffer.from('RIFF\x10\x00\x00\x00WEBPVP8 ', 'binary')

const dirs: string[] = []

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'agent-multimodal-'))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('multimodal image support', () => {
  it('serializes user image blocks as OpenAI image_url parts while keeping text-only messages as strings', async () => {
    const bodies: any[] = []
    const adapter = new OpenAIAdapter({
      baseURL: 'https://example.test/v1',
      fetch: async (_url, init) => {
        bodies.push(JSON.parse(String(init?.body)))
        return sseResponse([JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })])
      },
    })

    const options: GenerateOptions = {
      provider: 'test',
      model: 'gpt-4o',
      messages: [
        createUserMessage('plain text'),
        createUserMessage([
          { type: 'text', text: 'describe these' },
          createImageBlock({ mimeType: 'image/png', data: PNG_BYTES.toString('base64'), detail: 'high' }),
          createImageBlock({ url: 'https://example.test/pic.jpg' }),
        ]),
      ],
    }

    await collect(adapter.stream(options))
    expect(bodies).toHaveLength(1)
    expect(bodies[0].messages[0]).toEqual({ role: 'user', content: 'plain text' })
    expect(bodies[0].messages[1]).toEqual({
      role: 'user',
      content: [
        { type: 'text', text: 'describe these' },
        {
          type: 'image_url',
          image_url: { url: `data:image/png;base64,${PNG_BYTES.toString('base64')}`, detail: 'high' },
        },
        {
          type: 'image_url',
          image_url: { url: 'https://example.test/pic.jpg' },
        },
      ],
    })
  })

  it('flushes tool-result images in a synthetic user message after contiguous tool responses', async () => {
    let body: any
    const adapter = new OpenAIAdapter({
      baseURL: 'https://example.test/v1',
      fetch: async (_url, init) => {
        body = JSON.parse(String(init?.body))
        return sseResponse([JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })])
      },
    })

    const messages = [
      createUserMessage('check both screenshots'),
      createAssistantMessage([
        { type: 'tool-call', id: 'call-1', name: 'read', arguments: '{"path":"a.png"}' },
        { type: 'tool-call', id: 'call-2', name: 'read', arguments: '{"path":"b.jpg"}' },
      ]),
      createToolResultMessage('call-1', 'read', {
        content: 'Read image "a.png"',
        images: [createImageBlock({ mimeType: 'image/png', data: PNG_BYTES.toString('base64') })],
      }),
      createToolResultMessage('call-2', 'read', {
        content: 'Read image "b.jpg"',
        images: [createImageBlock({ mimeType: 'image/jpeg', data: JPEG_BYTES.toString('base64') })],
      }),
    ]

    await collect(adapter.stream({ provider: 'test', model: 'gpt-4o', messages }))
    expect(body.messages.map((m: any) => m.role)).toEqual(['user', 'assistant', 'tool', 'tool', 'user'])
    expect(body.messages[2]).toEqual({ role: 'tool', tool_call_id: 'call-1', content: 'Read image "a.png"' })
    expect(body.messages[3]).toEqual({ role: 'tool', tool_call_id: 'call-2', content: 'Read image "b.jpg"' })
    expect(body.messages[4]).toEqual({
      role: 'user',
      content: [
        { type: 'text', text: '[Tool image output]' },
        { type: 'image_url', image_url: { url: `data:image/png;base64,${PNG_BYTES.toString('base64')}` } },
        { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${JPEG_BYTES.toString('base64')}` } },
      ],
    })
  })

  it('reads PNG, JPEG, GIF, and WebP files as image attachments while rejecting other binaries', async () => {
    const dir = tempDir()
    writeFileSync(join(dir, 'a.png'), PNG_BYTES)
    writeFileSync(join(dir, 'b.jpg'), JPEG_BYTES)
    writeFileSync(join(dir, 'c.gif'), GIF_BYTES)
    writeFileSync(join(dir, 'd.webp'), WEBP_BYTES)
    writeFileSync(join(dir, 'other.bin'), Buffer.from([0x00, 0x01, 0x02, 0x03]))

    const ctx = new Context()
    await ctx.plugin(ToolsService)
    await ctx.plugin(builtinTools, { cwd: dir })

    const exec = (path: string) => ctx.tools.execute(
      { type: 'tool-call', id: 'c1', name: 'read', arguments: JSON.stringify({ path }) },
      { agent: undefined as never, signal: new AbortController().signal, callId: 'c1' },
    )

    const png = await exec('a.png')
    expect(png.isError).toBeFalsy()
    expect(png.content).toContain('image/png')
    expect(png.images).toEqual([{ type: 'image', mimeType: 'image/png', data: PNG_BYTES.toString('base64') }])

    expect((await exec('b.jpg')).images?.[0].mimeType).toBe('image/jpeg')
    expect((await exec('c.gif')).images?.[0].mimeType).toBe('image/gif')
    expect((await exec('d.webp')).images?.[0].mimeType).toBe('image/webp')

    const bin = await exec('other.bin')
    expect(bin.isError).toBe(true)
    expect(bin.content).toContain('binary')
    expect(bin.images).toBeUndefined()

    await ctx.fiber.dispose()
  })

  it('runs end-to-end agent turn with user image blocks and read-tool image output', async () => {
    const dir = tempDir()
    writeFileSync(join(dir, 'ui.png'), PNG_BYTES)

    const requests: any[] = []
    let callCount = 0
    const ctx = new Context()
    await mountHarness(ctx, {
      settings: {
        dir: '/nonexistent',
        model: { provider: 'openai', model: 'gpt-4o', baseURL: 'https://example.test/v1' },
        auth: { openai: 'sk-test' },
      },
      codingPrompt: false,
      skills: false,
    })
    await ctx.plugin(builtinTools, { cwd: dir })
    await ctx.plugin(OpenAIAdapterPlugin, {
      fetch: async (_url, init) => {
        requests.push(JSON.parse(String(init?.body)))
        callCount += 1
        if (callCount === 1) {
          return sseResponse([
            JSON.stringify({
              choices: [{
                delta: {
                  tool_calls: [{ index: 0, id: 'call-img', function: { name: 'read', arguments: '{"path":"ui.png"}' } }],
                },
              }],
            }),
            JSON.stringify({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] }),
          ])
        }
        return sseResponse([
          JSON.stringify({ choices: [{ delta: { content: 'Looks like a PNG.' } }] }),
          JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] }),
        ])
      },
    })

    const agent = ctx.agents.create({})
    agent.send([
      { type: 'text', text: 'Inspect ui.png' },
      createImageBlock({ url: 'https://example.test/ref.png' }),
    ])
    await agent.whenIdle()

    expect(requests).toHaveLength(2)
    expect(requests[0].messages[0].content).toEqual([
      { type: 'text', text: 'Inspect ui.png' },
      { type: 'image_url', image_url: { url: 'https://example.test/ref.png' } },
    ])
    const secondRoles = requests[1].messages.map((m: any) => m.role)
    expect(secondRoles).toEqual(['user', 'assistant', 'tool', 'user'])
    expect(requests[1].messages[3].content[1]).toEqual({
      type: 'image_url',
      image_url: { url: `data:image/png;base64,${PNG_BYTES.toString('base64')}` },
    })

    await ctx.fiber.dispose()
  })

  it('estimates image tokens with a fixed heuristic and summarizes/exports images cleanly', async () => {
    const hugeBase64 = 'A'.repeat(200_000)
    const userMsg = createUserMessage([
      createImageBlock({ mimeType: 'image/png', data: hugeBase64 }),
    ])
    const toolMsg = createToolResultMessage('c1', 'read', {
      content: 'Read image "x.png"',
      images: [createImageBlock({ mimeType: 'image/png', data: hugeBase64 })],
    })

    expect(estimateMessageTokens(userMsg)).toBe(4 + IMAGE_TOKEN_ESTIMATE)
    expect(estimateMessageTokens(toolMsg)).toBeLessThan(4 + IMAGE_TOKEN_ESTIMATE + 50)

    const serialized = serializeConversation([userMsg])
    expect(serialized).toBe('[User]: [image: image/png]')
    expect(serialized).not.toContain('AAAA')

    const ctx = new Context()
    await mountHarness(ctx, { codingPrompt: false, skills: false })
    const session = ctx.sessions.create()
    session.append('user/message', { turn: 1, message: userMsg })
    session.append('tool/result', { turn: 1, step: 1, message: toolMsg })

    expect(session.branchPoints()[0].preview).toBe('[image]')
    const md = exportSessionMarkdown(session)
    expect(md).toContain('[image: image/png]')
    expect(md).toContain('_Attached: [image: image/png]_')
    expect(md).not.toContain('AAAA')

    await ctx.fiber.dispose()
  })
})
