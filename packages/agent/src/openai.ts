/**
 * OpenAI-compatible chat-completions adapter. Works with OpenAI, DeepSeek,
 * and any gateway speaking the same wire protocol. Credentials and the base
 * URL come from plugin config or {@link SettingsService}.
 *
 * @module @cordisjs/plugin-agent/openai
 */

import type { Context } from 'cordis'
import { LlmError } from './llm.ts'
import type {
  FinishReason,
  GenerateOptions,
  ImageBlock,
  LlmAdapter,
  Message,
  StreamChunk,
  TokenUsage,
  ToolCallBlock,
} from './types.ts'

export interface OpenAIAdapterConfig {
  /** Provider endpoint root. Default `https://api.openai.com/v1`. */
  baseURL?: string
  apiKey?: string
  /** Injectable `fetch` for tests. Defaults to the global implementation. */
  fetch?: typeof fetch
  headers?: Record<string, string>
}

/** Streaming chat-completions adapter. */
export class OpenAIAdapter implements LlmAdapter {
  constructor(private readonly config: OpenAIAdapterConfig = {}) {}

  async* stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const fetchImpl = this.config.fetch ?? globalThis.fetch
    if (!fetchImpl) throw new LlmError('no fetch implementation available', 'NO_FETCH')

    const baseURL = (this.config.baseURL ?? 'https://api.openai.com/v1').replace(/\/+$/, '')
    const body: Record<string, unknown> = {
      model: options.model,
      messages: toOpenAIMessages(options),
      stream: true,
      stream_options: { include_usage: true },
    }
    if (options.tools && options.tools.length > 0) body.tools = toOpenAITools(options)
    if (options.temperature !== undefined) body.temperature = options.temperature
    if (options.maxTokens !== undefined) body.max_tokens = options.maxTokens

    const response = await fetchImpl(`${baseURL}/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...this.config.apiKey ? { authorization: `Bearer ${this.config.apiKey}` } : {},
        ...this.config.headers,
      },
      body: JSON.stringify(body),
      signal: options.signal,
    })

    if (!response.ok) {
      const detail = await response.text().catch(() => '')
      throw new LlmError(
        `provider returned HTTP ${response.status}${detail ? `: ${detail.slice(0, 500)}` : ''}`,
        'PROVIDER_HTTP',
        {
          status: response.status,
          ...parseRetryAfter(response.headers.get('retry-after')),
        },
      )
    }
    if (!response.body) throw new LlmError('provider returned an empty body', 'NO_BODY')

    let finish: FinishReason = 'stop'
    for await (const data of parseSSE(response.body)) {
      if (data === '[DONE]') break
      let json: any
      try {
        json = JSON.parse(data)
      } catch {
        continue
      }
      if (json.usage) yield { type: 'usage', usage: toUsage(json.usage) }
      const choice = json.choices?.[0]
      if (!choice) continue
      const delta = choice.delta ?? {}
      if (typeof delta.content === 'string' && delta.content.length > 0) {
        yield { type: 'text-delta', index: 0, text: delta.content }
      }
      if (typeof delta.reasoning_content === 'string' && delta.reasoning_content.length > 0) {
        yield { type: 'reasoning-delta', index: 1, text: delta.reasoning_content }
      }
      if (Array.isArray(delta.tool_calls)) {
        for (const call of delta.tool_calls) {
          yield {
            type: 'tool-call-delta',
            index: 2 + (call.index ?? 0),
            id: call.id ?? '',
            ...call.function?.name === undefined ? {} : { name: call.function.name },
            argumentsDelta: call.function?.arguments ?? '',
          }
        }
      }
      if (choice.finish_reason) finish = mapFinish(choice.finish_reason)
    }
    yield { type: 'finish', reason: finish }
  }
}

function toOpenAIMessages(options: GenerateOptions): unknown[] {
  const messages: unknown[] = []
  const pendingToolImages: ImageBlock[] = []
  const flushToolImages = () => {
    if (pendingToolImages.length === 0) return
    const parts: unknown[] = [{ type: 'text', text: '[Tool image output]' }]
    for (const image of pendingToolImages.splice(0)) {
      const part = toOpenAIImagePart(image)
      if (part) parts.push(part)
    }
    if (parts.length > 1) messages.push({ role: 'user', content: parts })
  }

  if (options.system) messages.push({ role: 'system', content: options.system })
  for (const message of options.messages) {
    if (message.role !== 'tool') flushToolImages()
    switch (message.role) {
      case 'user':
        messages.push({ role: 'user', content: toOpenAIUserContent(message) })
        break
      case 'system':
        messages.push({ role: 'system', content: textOf(message) })
        break
      case 'assistant': {
        const reasoning = message.content
          .filter(block => block.type === 'reasoning')
          .map(block => (block as { text: string }).text)
          .join('')
        const toolCalls = message.content
          .filter((block): block is ToolCallBlock => block.type === 'tool-call')
          .map(block => ({
            id: block.id,
            type: 'function',
            function: { name: block.name, arguments: block.arguments || '{}' },
          }))
        messages.push({
          role: 'assistant',
          content: textOf(message) || null,
          ...reasoning ? { reasoning_content: reasoning } : {},
          ...toolCalls.length > 0 ? { tool_calls: toolCalls } : {},
        })
        break
      }
      case 'tool':
        for (const block of message.content) {
          if (block.type === 'tool-result') {
            messages.push({ role: 'tool', tool_call_id: block.id, content: block.content })
            if (block.images && block.images.length > 0) pendingToolImages.push(...block.images)
          }
        }
        break
    }
  }
  flushToolImages()
  return messages
}

function toOpenAIUserContent(message: Message): string | unknown[] {
  const hasImage = message.content.some(block => block.type === 'image')
  if (!hasImage) return textOf(message)
  const parts: unknown[] = []
  for (const block of message.content) {
    if (block.type === 'text') {
      if (block.text.length > 0) parts.push({ type: 'text', text: block.text })
    } else if (block.type === 'image') {
      const part = toOpenAIImagePart(block)
      if (part) parts.push(part)
    }
  }
  return parts.length > 0 ? parts : ''
}

function toOpenAIImagePart(block: ImageBlock): unknown | undefined {
  const url = block.url ?? (block.data ? `data:${block.mimeType};base64,${block.data}` : undefined)
  if (!url) return undefined
  return {
    type: 'image_url',
    image_url: {
      url,
      ...block.detail ? { detail: block.detail } : {},
    },
  }
}

function toOpenAITools(options: GenerateOptions): unknown[] {
  return options.tools!.map(tool => ({
    type: 'function',
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    },
  }))
}

function textOf(message: Message): string {
  return message.content
    .filter(block => block.type === 'text')
    .map(block => (block as { text: string }).text)
    .join('')
}

/** Parse `Retry-After` seconds or HTTP date into a millisecond delay. */
function parseRetryAfter(value: string | null): { retryAfterMs?: number } {
  if (!value) return {}
  const seconds = Number(value)
  if (Number.isFinite(seconds) && seconds >= 0) return { retryAfterMs: seconds * 1000 }
  const date = Date.parse(value)
  if (Number.isFinite(date)) return { retryAfterMs: Math.max(0, date - Date.now()) }
  return {}
}

function mapFinish(reason: string): FinishReason {
  switch (reason) {
    case 'length':
    case 'max_tokens':
      return 'max-tokens'
    case 'tool_calls':
    case 'function_call':
      return 'tool-calls'
    case 'content_filter':
      return 'error'
    default:
      return 'stop'
  }
}

function toUsage(usage: any): TokenUsage {
  const inputTokens = Number(usage.prompt_tokens ?? 0)
  const outputTokens = Number(usage.completion_tokens ?? 0)
  return {
    inputTokens,
    outputTokens,
    ...usage.total_tokens === undefined ? {} : { totalTokens: Number(usage.total_tokens) },
    ...usage.prompt_cache_hit_tokens === undefined ? {} : { cacheReadTokens: Number(usage.prompt_cache_hit_tokens) },
    ...usage.prompt_cache_miss_tokens === undefined ? {} : { cacheWriteTokens: Number(usage.prompt_cache_miss_tokens) },
  }
}

/** Decode an SSE byte stream into `data:` payloads. */
async function* parseSSE(body: ReadableStream<Uint8Array>): AsyncIterable<string> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let index: number
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index).replace(/\r$/, '')
        buffer = buffer.slice(index + 1)
        if (line.startsWith('data:')) yield line.slice(5).trim()
      }
    }
    if (buffer.startsWith('data:')) yield buffer.slice(5).trim()
  } finally {
    reader.releaseLock()
  }
}

export interface OpenAIAdapterPluginConfig extends OpenAIAdapterConfig {
  /** Provider route to register. Defaults to the loaded model profile. */
  provider?: string
}

/**
 * Register an {@link OpenAIAdapter} on `ctx.llm`. Resolves `baseURL` and
 * `apiKey` from `ctx.settings` when not given explicitly.
 */
export const OpenAIAdapterPlugin = {
  name: 'openai-adapter',
  inject: ['llm'],
  apply(ctx: Context, config: OpenAIAdapterPluginConfig = {}) {
    const settings = ctx.get('settings')
    const provider = config.provider ?? settings?.model.provider ?? 'openai'
    ctx.llm.register(provider, new OpenAIAdapter({
      baseURL: config.baseURL ?? settings?.baseURL(provider),
      apiKey: config.apiKey ?? settings?.apiKey(provider),
      fetch: config.fetch,
      headers: config.headers,
    }))
  },
}
