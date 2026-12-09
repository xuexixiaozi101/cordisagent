/**
 * The summarization plugin. When mounted, the agent compacts long history with
 * an LLM-generated checkpoint instead of only dropping old messages: older
 * messages become a structured summary (with a file list for the summarized
 * span), recent history is kept verbatim, and the result is appended to the session as a
 * durable `compaction` event. Unmount it (or disable it) and the agent falls
 * back to the cheap oldest-first trim in {@link compactMessages}.
 *
 * @module @cordisjs/plugin-agent/compaction-service
 */

import { Context, Service } from 'cordis'
import { BlockAssembler, createUserMessage } from './message.ts'
import {
  BRANCH_SUMMARY_PREAMBLE,
  buildBranchSummaryPrompt,
  buildSummarizationPrompt,
  type CompactionSettings,
  compactMessages,
  computeFileLists,
  createFileOps,
  DEFAULT_COMPACTION_SETTINGS,
  estimateMessagesTokens,
  estimateTokens,
  shouldCompact as exceedsThreshold,
  extractFileOpsFromMessages,
  findCutPoint,
  formatFileOperations,
  SUMMARIZATION_SYSTEM_PROMPT,
} from './compaction.ts'
import type { Session, SessionEvent } from './session.ts'
import type { BranchSummaryEntry, CompactionEntry, GenerateOptions, Message, TextBlock } from './types.ts'

/** Summarization policy and prompt overrides. */
export interface CompactionServiceConfig {
  /** Whether automatic compaction runs. Default `true`. */
  enabled?: boolean
  /** Tokens kept free below the context window. Default 16384. */
  reserveTokens?: number
  /** Estimated tokens of recent history kept verbatim. Default 20000. */
  keepRecentTokens?: number
  /** Upper bound for the generated summary. Default 8192. */
  maxSummaryTokens?: number
  /** Extra focus appended to the summarization prompt. */
  instructions?: string
  /** Override the summarization system prompt. */
  system?: string
  /** Minimum estimated tokens in `toSummarize` before spending an LLM summary call. */
  minSummarizeTokens?: number
}

/** One branch-summarization request, prepared by the agent. */
export interface BranchSummaryRequest {
  session: Session
  /** Abandoned entries to summarize, in chronological order. */
  entries: SessionEvent[]
  provider: string
  model: string
  /** Context window used to budget the serialized conversation. */
  contextWindow?: number
  customInstructions?: string
  /** Bypass the minimum-prefix guard (used during overflow recovery). */
  force?: boolean
  signal?: AbortSignal
}

/** One compaction request, prepared by the agent. */
export interface CompactionRequest {
  session: Session
  /** The current projected history. */
  messages: Message[]
  provider: string
  model: string
  /** Estimated tokens before compaction. */
  tokensBefore?: number
  customInstructions?: string
  /** Bypass the minimum-prefix guard (used during overflow recovery). */
  force?: boolean
  signal?: AbortSignal
}

export class CompactionService extends Service {
  static inject = ['llm']

  constructor(ctx: Context, private readonly config: CompactionServiceConfig = {}) {
    super(ctx, 'compaction')
  }

  get settings(): CompactionSettings {
    return {
      enabled: this.config.enabled ?? DEFAULT_COMPACTION_SETTINGS.enabled,
      reserveTokens: this.config.reserveTokens ?? DEFAULT_COMPACTION_SETTINGS.reserveTokens,
      keepRecentTokens: this.config.keepRecentTokens ?? DEFAULT_COMPACTION_SETTINGS.keepRecentTokens,
    }
  }

  /** Whether the current context has crossed the compaction threshold. */
  shouldCompact(contextTokens: number, contextWindow: number, reserveTokens?: number): boolean {
    const settings = this.settings
    if (reserveTokens === undefined) return exceedsThreshold(contextTokens, contextWindow, settings)
    return exceedsThreshold(contextTokens, contextWindow, {
      ...settings,
      reserveTokens: Math.max(settings.reserveTokens, reserveTokens),
    })
  }

  /**
   * Summarize older history and return the durable checkpoint to append. Returns
   * `undefined` when there is nothing new to summarize.
   */
  async compact(request: CompactionRequest): Promise<CompactionEntry | undefined> {
    const { session, messages, provider, model, signal } = request
    const settings = this.settings
    const previousSummary = session.lastCompactionSummary()
    const { firstKeptIndex } = findCutPoint(messages, settings.keepRecentTokens)

    let toSummarize = messages.slice(0, firstKeptIndex)
    // A leading projected summary is carried forward via `previousSummary`, not re-summarized.
    if (previousSummary && toSummarize[0]?.id.startsWith('compaction')) toSummarize = toSummarize.slice(1)
    if (toSummarize.length === 0) return undefined

    const summarizedTokens = estimateMessagesTokens(toSummarize)
    const minSummarizeTokens = this.config.minSummarizeTokens
      ?? Math.min(800, Math.max(64, Math.floor(settings.keepRecentTokens * 0.4)))
    if (!request.force && summarizedTokens < minSummarizeTokens) return undefined

    const fileOps = createFileOps()
    extractFileOpsFromMessages(toSummarize, fileOps)
    const { readFiles, modifiedFiles } = computeFileLists(fileOps)

    const prompt = buildSummarizationPrompt(toSummarize, {
      previousSummary,
      customInstructions: request.customInstructions ?? this.config.instructions,
    })
    const maxTokens = Math.max(
      256,
      Math.min(this.config.maxSummaryTokens ?? 2048, Math.floor(settings.reserveTokens * 0.35)),
    )

    const options: GenerateOptions = {
      provider,
      model,
      system: this.config.system ?? SUMMARIZATION_SYSTEM_PROMPT,
      messages: [createUserMessage(prompt)],
      maxTokens,
      ...signal === undefined ? {} : { signal },
    }

    const assembler = new BlockAssembler()
    for await (const chunk of this.ctx.llm.stream(options)) assembler.push(chunk)
    if (assembler.finish === 'error') throw new Error('summarization request failed')
    if (assembler.blocks().some(block => block.type === 'tool-call')) {
      throw new Error('summarization attempted to call a tool')
    }
    const summary = assembler.blocks()
      .filter((block): block is TextBlock => block.type === 'text')
      .map(block => block.text)
      .join('')
      .trim()
    if (!summary) throw new Error('summarization produced no text')

    const fullSummary = summary + formatFileOperations(readFiles, modifiedFiles)
    const keptMessages = messages.slice(firstKeptIndex)
    const summaryTokens = estimateTokens(fullSummary) + 4
    // Skip checkpoints that would actually grow the projected context.
    if (!request.force && summaryTokens >= summarizedTokens) return undefined

    const tokensBefore = request.tokensBefore ?? estimateMessagesTokens(messages)
    const tokensAfter = summaryTokens + estimateMessagesTokens(keptMessages)

    return {
      summary: fullSummary,
      firstKeptMessageId: messages[firstKeptIndex]?.id ?? null,
      tokensBefore,
      tokensAfter,
      readFiles,
      modifiedFiles,
      provider,
      model,
      ...assembler.usage === undefined ? {} : { usage: assembler.usage },
    }
  }

  /**
   * Summarize the abandoned path of a branch navigation. Returns the summary
   * entry (without `fromId`, which the session records) or `undefined` when
   * there is nothing worth summarizing.
   */
  async summarizeBranch(request: BranchSummaryRequest): Promise<Omit<BranchSummaryEntry, 'fromId'> | undefined> {
    const { session, provider, model, signal } = request
    let messages = session.messagesForEvents(request.entries)
    if (messages.length === 0) return undefined

    const settings = this.settings
    const budget = request.contextWindow && request.contextWindow > settings.reserveTokens
      ? request.contextWindow - settings.reserveTokens
      : 0
    messages = compactMessages(messages, budget)

    const fileOps = createFileOps()
    extractFileOpsFromMessages(messages, fileOps)
    const { readFiles, modifiedFiles } = computeFileLists(fileOps)
    const prompt = buildBranchSummaryPrompt(messages, {
      customInstructions: request.customInstructions ?? this.config.instructions,
    })
    const maxTokens = Math.max(512, Math.min(this.config.maxSummaryTokens ?? 4096, 4096))

    const options: GenerateOptions = {
      provider,
      model,
      system: this.config.system ?? SUMMARIZATION_SYSTEM_PROMPT,
      messages: [createUserMessage(prompt)],
      maxTokens,
      ...signal === undefined ? {} : { signal },
    }

    const assembler = new BlockAssembler()
    for await (const chunk of this.ctx.llm.stream(options)) assembler.push(chunk)
    if (assembler.finish === 'error') throw new Error('branch summarization request failed')
    if (assembler.blocks().some(block => block.type === 'tool-call')) {
      throw new Error('branch summarization attempted to call a tool')
    }
    const summary = assembler.blocks()
      .filter((block): block is TextBlock => block.type === 'text')
      .map(block => block.text)
      .join('')
      .trim()
    if (!summary) throw new Error('branch summarization produced no text')

    return {
      summary: BRANCH_SUMMARY_PREAMBLE + summary + formatFileOperations(readFiles, modifiedFiles),
      readFiles,
      modifiedFiles,
      provider,
      model,
      ...assembler.usage === undefined ? {} : { usage: assembler.usage },
    }
  }
}

export default CompactionService
