/**
 * Message construction helpers and the stream-to-blocks assembler.
 *
 * @module @cordisjs/plugin-agent/message
 */

import type { ContentBlock, FinishReason, ImageBlock, ImageDetail, Message, StreamChunk, TokenUsage, ToolResult } from './types.ts'

let counter = 0

/** Prefix and suffix wrapping a compaction summary projected into context. */
export const COMPACTION_SUMMARY_PREFIX = `The conversation history before this point was compacted into the following summary:\n\n<summary>\n`
export const COMPACTION_SUMMARY_SUFFIX = `\n</summary>`

/** Prefix and suffix wrapping a branch summary projected into context. */
export const BRANCH_SUMMARY_PREFIX = `The following is a summary of a branch that this conversation came back from:\n\n<summary>\n`
export const BRANCH_SUMMARY_SUFFIX = `\n</summary>`

/** Allocate a process-local unique identity. */
export function createId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${(++counter).toString(36)}`
}

export function createUserMessage(input: string | ContentBlock[]): Message {
  const content: ContentBlock[] = typeof input === 'string'
    ? [{ type: 'text', text: input }]
    : input
  return { id: createId('user'), role: 'user', content }
}

export function createImageBlock(
  source:
    | { data: string; mimeType: string; detail?: ImageDetail }
    | { url: string; mimeType?: string; detail?: ImageDetail },
): ImageBlock {
  if ('data' in source) {
    return {
      type: 'image',
      mimeType: source.mimeType,
      data: source.data,
      ...source.detail ? { detail: source.detail } : {},
    }
  }
  return {
    type: 'image',
    mimeType: source.mimeType ?? 'image/*',
    url: source.url,
    ...source.detail ? { detail: source.detail } : {},
  }
}

export function createAssistantMessage(content: ContentBlock[]): Message {
  return { id: createId('assistant'), role: 'assistant', content }
}

/** Fold a durable compaction summary into the one user message the model sees. */
export function createCompactionSummaryMessage(summary: string, _tokensBefore: number): Message {
  return {
    id: createId('compaction'),
    role: 'user',
    content: [{ type: 'text', text: COMPACTION_SUMMARY_PREFIX + summary + COMPACTION_SUMMARY_SUFFIX }],
  }
}

/** Fold a durable branch summary into the one user message the model sees. */
export function createBranchSummaryMessage(summary: string, _fromId: string | null): Message {
  return {
    id: createId('branch'),
    role: 'user',
    content: [{ type: 'text', text: BRANCH_SUMMARY_PREFIX + summary + BRANCH_SUMMARY_SUFFIX }],
  }
}

export function createToolResultMessage(callId: string, name: string, result: ToolResult): Message {
  return {
    id: createId('tool'),
    role: 'tool',
    content: [{
      type: 'tool-result',
      id: callId,
      name,
      content: result.content,
      ...result.images && result.images.length > 0 ? { images: result.images } : {},
      ...result.isError ? { isError: true } : {},
    }],
  }
}

/**
 * Fold a raw chunk stream into canonical content blocks. Interleaved deltas
 * are correlated by block index; unknown chunks are ignored.
 */
export class BlockAssembler {
  private _blocks: ContentBlock[] = []
  private _finish: FinishReason | undefined
  private _usage: TokenUsage | undefined

  push(chunk: StreamChunk): void {
    switch (chunk.type) {
      case 'text-delta': {
        const block = this.block(chunk.index, 'text')
        block.text += chunk.text
        break
      }
      case 'reasoning-delta': {
        const block = this.block(chunk.index, 'reasoning')
        block.text += chunk.text
        break
      }
      case 'tool-call-delta': {
        const block = this.block(chunk.index, 'tool-call')
        if (chunk.id) block.id = chunk.id
        if (chunk.name) block.name = chunk.name
        block.arguments += chunk.argumentsDelta
        break
      }
      case 'usage':
        this._usage = chunk.usage
        break
      case 'finish':
        this._finish = chunk.reason
        break
    }
  }

  private block<T extends ContentBlock['type']>(index: number, type: T): Extract<ContentBlock, { type: T }> {
    let block = this._blocks[index]
    if (!block || block.type !== type) {
      block = this._blocks[index] = createBlock(type)
    }
    return block as Extract<ContentBlock, { type: T }>
  }

  /** Canonical blocks in first-seen order, dropping sparse holes. */
  blocks(): ContentBlock[] {
    return this._blocks.filter((block): block is ContentBlock => block !== undefined)
  }

  /** Terminal reason; defaults to `stop` when the adapter omitted one. */
  get finish(): FinishReason {
    return this._finish ?? 'stop'
  }

  get usage(): TokenUsage | undefined {
    return this._usage
  }
}

function createBlock(type: ContentBlock['type']): ContentBlock {
  switch (type) {
    case 'text': return { type: 'text', text: '' }
    case 'reasoning': return { type: 'reasoning', text: '' }
    case 'tool-call': return { type: 'tool-call', id: createId('call'), name: '', arguments: '' }
    default: throw new Error(`cannot assemble block of type "${type}"`)
  }
}
