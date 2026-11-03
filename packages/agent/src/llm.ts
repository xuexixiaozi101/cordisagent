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
} as const

export type LlmErrorCode = typeof LlmErrorCode[keyof typeof LlmErrorCode]

/** A provider or transport failure carrying a routing code. */
export class LlmError extends Error {
  constructor(message: string, readonly code: string, options?: { cause?: unknown }) {
    super(message, options)
    this.name = 'LlmError'
  }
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
