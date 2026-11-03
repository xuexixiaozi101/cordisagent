import type { Context } from 'cordis'
import {
  AgentService,
  LlmService,
  SessionService,
  SettingsService,
  SystemPromptService,
  ToolsService,
  type SessionServiceConfig,
  type SettingsConfig,
} from '../src/index.js'
import type { GenerateOptions, LlmAdapter, StreamChunk } from '../src/index.js'

/** An adapter that replays a fixed script of chunks per model call. */
export class ScriptedAdapter implements LlmAdapter {
  readonly calls: GenerateOptions[] = []

  constructor(private readonly script: StreamChunk[][] | ((call: number) => StreamChunk[])) {}

  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const call = this.calls.length
    this.calls.push(options)
    const chunks = typeof this.script === 'function' ? this.script(call) : this.script[call]
    if (!chunks) throw new Error(`unexpected model call #${call + 1}`)
    for (const chunk of chunks) {
      await Promise.resolve()
      yield chunk
    }
  }
}

export function text(content: string): StreamChunk[] {
  return [{ type: 'text-delta', index: 0, text: content }, { type: 'finish', reason: 'stop' }]
}

export function toolCall(id: string, name: string, args: unknown): StreamChunk[] {
  return [
    { type: 'tool-call-delta', index: 0, id, name, argumentsDelta: JSON.stringify(args) },
    { type: 'finish', reason: 'tool-calls' },
  ]
}

/** Build an HTTP `Response` whose body is an SSE stream of the given payloads. */
export function sseResponse(payloads: string[], init: ResponseInit = {}): Response {
  const encoder = new TextEncoder()
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const payload of payloads) controller.enqueue(encoder.encode(`data: ${payload}\n\n`))
      controller.enqueue(encoder.encode('data: [DONE]\n\n'))
      controller.close()
    },
  })
  return new Response(body, { status: 200, ...init })
}

/** Collect a chunk stream into an array. */
export async function collect(stream: AsyncIterable<StreamChunk>): Promise<StreamChunk[]> {
  const chunks: StreamChunk[] = []
  for await (const chunk of stream) chunks.push(chunk)
  return chunks
}

/** Mount the standard services one by one, awaiting each activation. */
export async function mountServices(ctx: Context, config: {
  settings?: SettingsConfig
  sessions?: SessionServiceConfig
} = {}): Promise<void> {
  await ctx.plugin(LlmService)
  await ctx.plugin(ToolsService)
  await ctx.plugin(SettingsService, config.settings ?? {})
  await ctx.plugin(SystemPromptService)
  await ctx.plugin(SessionService, config.sessions ?? {})
  await ctx.plugin(AgentService)
}
