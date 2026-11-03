/**
 * The LLM adapter seam. Adapters own provider wire protocols; the harness only
 * sees {@link StreamChunk}s and registered provider routes.
 *
 * @module @cordisjs/plugin-agent/llm
 */

import { Context, Service } from 'cordis'
import type { GenerateOptions, LlmAdapter, StreamChunk } from './types.ts'

/** Stable machine-routing codes for provider-neutral failures. */
export const LlmErrorCode = {
  NO_ADAPTER: 'NO_ADAPTER',
  TIMEOUT: 'TIMEOUT',
} as const

export type LlmErrorCode = typeof LlmErrorCode[keyof typeof LlmErrorCode]

/** A provider or transport failure carrying a routing code. */
export class LlmError extends Error {
  constructor(
    message: string,
    readonly code: string,
    options: { cause?: unknown; status?: number; retryAfterMs?: number } = {},
  ) {
    super(message, { cause: options.cause })
    this.name = 'LlmError'
    this.status = options.status
    this.retryAfterMs = options.retryAfterMs
  }

  /** HTTP status when the failure came from a provider response. */
  readonly status?: number
  /** Provider-requested retry delay parsed from `Retry-After`, when present. */
  readonly retryAfterMs?: number
}

/** Whether an error looks like the provider rejecting an over-long context. */
export function isContextOverflowError(error: unknown): boolean {
  const text = error instanceof Error ? error.message : String(error)
  return /(?:context (?:length|window)|maximum context|prompt is too long|reduce the length|too many tokens|token limit|context.*exceed)/i.test(text)
}

/**
 * Retry only transport failures, rate limits, and server-side failures. Auth,
 * validation, and unknown-route errors are terminal.
 */
export function isRetryableError(error: unknown): boolean {
  if (error instanceof LlmError) {
    if (error.code === LlmErrorCode.NO_ADAPTER) return false
    if (error.status !== undefined) {
      if (error.status === 408 || error.status === 409 || error.status === 425) return true
      if (error.status === 429) return true
      if (error.status >= 500) return true
      return false
    }
    return true
  }
  return true
}

export class LlmService extends Service {
  private readonly adapters = new Map<string, LlmAdapter>()

  constructor(ctx: Context) {
    super(ctx, 'llm')
  }

  /** Register an adapter for a provider route; disposal unregisters it. */
  register(provider: string, adapter: LlmAdapter): () => void {
    return this.ctx.effect(() => {
      if (this.adapters.has(provider)) {
        throw new Error(`llm adapter for provider "${provider}" is already registered`)
      }
      this.adapters.set(provider, adapter)
      return () => {
        this.adapters.delete(provider)
      }
    }, `ctx.llm.register(${provider})`)
  }

  get(provider: string): LlmAdapter | undefined {
    return this.adapters.get(provider)
  }

  providers(): string[] {
    return [...this.adapters.keys()]
  }

  /** Whether a provider route is currently serviceable. */
  has(provider: string): boolean {
    return this.adapters.has(provider)
  }

  /** Stream one request through its adapter, or fail with `NO_ADAPTER`. */
  stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const adapter = this.adapters.get(options.provider)
    if (!adapter) {
      throw new LlmError(
        `no llm adapter registered for provider "${options.provider}"`,
        LlmErrorCode.NO_ADAPTER,
      )
    }
    return adapter.stream(options)
  }
}

export default LlmService
