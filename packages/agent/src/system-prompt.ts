/**
 * System-prompt assembly. Plugins contribute named, ordered sections; each
 * request renders the live section list, so a section may read current state.
 *
 * @module @cordisjs/plugin-agent/system-prompt
 */

import { Context, Service } from 'cordis'

/** One named contribution to the system prompt. */
export interface PromptSection {
  /** Stable identity; registering the same name twice replaces the section. */
  name: string
  /** Static text or a live producer; empty/undefined sections are omitted. */
  content: string | (() => string | undefined)
  /** Lower sorts first; equal orders keep registration order. Default 0. */
  order?: number
}

export class SystemPromptService extends Service {
  private readonly sections = new Map<string, PromptSection>()

  constructor(ctx: Context) {
    super(ctx, 'systemPrompt')
  }

  /** Contribute a section; disposal removes it. */
  register(section: PromptSection): () => void {
    return this.ctx.effect(() => {
      this.sections.set(section.name, section)
      return () => {
        this.sections.delete(section.name)
      }
    }, `ctx.systemPrompt.register(${section.name})`)
  }

  /** Render the ordered, non-empty sections joined by blank lines. */
  render(): string {
    return [...this.sections.values()]
      .map((section, index) => ({ section, index }))
      .sort((a, b) => (a.section.order ?? 0) - (b.section.order ?? 0) || a.index - b.index)
      .map(({ section }) => typeof section.content === 'function' ? section.content() : section.content)
      .filter((text): text is string => typeof text === 'string' && text.trim().length > 0)
      .map(text => text.trim())
      .join('\n\n')
  }
}

/** Join two optional prompt fragments with a blank line. */
export function joinPrompts(...parts: (string | undefined)[]): string | undefined {
  const joined = parts
    .filter((part): part is string => typeof part === 'string' && part.trim().length > 0)
    .map(part => part.trim())
    .join('\n\n')
  return joined.length > 0 ? joined : undefined
}

export default SystemPromptService
