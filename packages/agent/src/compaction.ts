/**
 * Context-window hygiene, modeled on Pi's `core/compaction/`.
 *
 * This module is pure: token estimation, the compaction threshold, the cut-point
 * search that keeps recent history intact, and the prompt/serialization helpers
 * used to summarize older messages. The {@link CompactionService} plugin turns
 * these into durable `compaction` session events.
 *
 * `compactMessages` remains as a cheap, no-LLM fallback used when no summarizer
 * is mounted: it drops the oldest messages to fit a budget.
 *
 * @module @cordisjs/plugin-agent/compaction
 */

import type { ContentBlock, Message, TextBlock, TokenUsage } from './types.ts'

/** Rough provider-independent token estimate for one string. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4)
}

function blockTokens(block: ContentBlock): number {
  switch (block.type) {
    case 'text':
    case 'reasoning':
      return estimateTokens(block.text)
    case 'tool-call':
      return estimateTokens(block.name) + estimateTokens(block.arguments)
    case 'tool-result':
      return estimateTokens(block.content)
  }
}

/** Estimated tokens for one message, including a small per-message overhead. */
export function estimateMessageTokens(message: Message): number {
  return 4 + message.content.reduce((sum, block) => sum + blockTokens(block), 0)
}

/** Estimated tokens for an ordered message list. */
export function estimateMessagesTokens(messages: Message[]): number {
  return messages.reduce((sum, message) => sum + estimateMessageTokens(message), 0)
}

/** Durable compaction policy. */
export interface CompactionSettings {
  enabled: boolean
  /** Tokens kept free below the context window for the prompt and the response. */
  reserveTokens: number
  /** Estimated tokens of recent history kept verbatim after a compaction. */
  keepRecentTokens: number
}

export const DEFAULT_COMPACTION_SETTINGS: CompactionSettings = {
  enabled: true,
  reserveTokens: 16384,
  keepRecentTokens: 20000,
}

/** Total context tokens from one usage report, preferring the provider total. */
export function calculateContextTokens(usage: TokenUsage): number {
  return usage.totalTokens
    || usage.inputTokens + usage.outputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0)
}

export interface ContextUsage {
  tokens: number
  usageTokens: number
  trailingTokens: number
}

/**
 * Estimate the current context size. When a usage report is available it anchors
 * the estimate to the last assistant message; messages after it are estimated.
 * Otherwise every message is estimated (`chars/4`).
 */
export function estimateContextTokens(messages: Message[], usage?: TokenUsage): ContextUsage {
  if (!usage) {
    const tokens = estimateMessagesTokens(messages)
    return { tokens, usageTokens: 0, trailingTokens: tokens }
  }
  let lastAssistant = -1
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'assistant') {
      lastAssistant = i
      break
    }
  }
  const usageTokens = calculateContextTokens(usage)
  let trailingTokens = 0
  for (let i = lastAssistant + 1; i < messages.length; i++) trailingTokens += estimateMessageTokens(messages[i])
  return { tokens: usageTokens + trailingTokens, usageTokens, trailingTokens }
}

/** Whether the context has crossed the compaction threshold for a window. */
export function shouldCompact(
  contextTokens: number,
  contextWindow: number,
  settings: CompactionSettings,
): boolean {
  if (!settings.enabled || contextWindow <= 0) return false
  return contextTokens > contextWindow - settings.reserveTokens
}

export interface CutPoint {
  /** Index of the first message kept after the summary. */
  firstKeptIndex: number
}

function isCutPointMessage(message: Message): boolean {
  return message.role === 'user' || message.role === 'assistant'
}

/**
 * Find where to split history so roughly `keepRecentTokens` of recent messages
 * are kept. Walks newest-to-oldest, and always cuts at a user or assistant
 * message so a tool call and its tool results are never separated.
 */
export function findCutPoint(messages: Message[], keepRecentTokens: number): CutPoint {
  const cutPoints: number[] = []
  for (let i = 0; i < messages.length; i++) {
    if (isCutPointMessage(messages[i])) cutPoints.push(i)
  }
  if (cutPoints.length === 0) return { firstKeptIndex: 0 }

  let accumulated = 0
  let cutIndex = cutPoints[0]
  for (let i = messages.length - 1; i >= 0; i--) {
    accumulated += estimateMessageTokens(messages[i])
    if (accumulated >= keepRecentTokens) {
      cutIndex = cutPoints.find(candidate => candidate >= i) ?? cutPoints[cutPoints.length - 1]
      break
    }
  }
  return { firstKeptIndex: cutIndex }
}

/**
 * Drop oldest messages until the list fits `budget`. The most recent message is
 * always kept, and a leading `tool` result is never left orphaned. Used as the
 * no-summarizer fallback.
 */
export function compactMessages(messages: Message[], budget: number): Message[] {
  if (budget <= 0) return messages
  let total = estimateMessagesTokens(messages)
  if (total <= budget) return messages

  let cut = 0
  while (cut < messages.length - 1 && total > budget) {
    total -= estimateMessageTokens(messages[cut++])
  }
  while (cut < messages.length && messages[cut].role === 'tool') cut++
  return cut === 0 ? messages : messages.slice(cut)
}

// ============================================================================
// File operation tracking
// ============================================================================

export interface FileOperations {
  read: Set<string>
  written: Set<string>
  edited: Set<string>
}

export function createFileOps(): FileOperations {
  return { read: new Set(), written: new Set(), edited: new Set() }
}

/** Extract read/write/edit paths from assistant tool calls into `fileOps`. */
export function extractFileOpsFromMessages(messages: Message[], fileOps: FileOperations): void {
  for (const message of messages) {
    if (message.role !== 'assistant') continue
    for (const block of message.content) {
      if (block.type !== 'tool-call') continue
      let args: Record<string, unknown> | undefined
      try {
        args = block.arguments ? JSON.parse(block.arguments) : undefined
      } catch {
        continue
      }
      addFileOp(block.name, args, fileOps)
    }
  }
}

function addFileOp(toolName: string, args: Record<string, unknown> | undefined, fileOps: FileOperations): void {
  const path = typeof args?.path === 'string' ? args.path : undefined
  if (!path) return
  switch (toolName) {
    case 'read': fileOps.read.add(path); break
    case 'write': fileOps.written.add(path); break
    case 'edit': fileOps.edited.add(path); break
  }
}

/** Split tracked paths into files only read and files modified, sorted. */
export function computeFileLists(fileOps: FileOperations): { readFiles: string[]; modifiedFiles: string[] } {
  const modified = new Set([...fileOps.edited, ...fileOps.written])
  const readOnly = [...fileOps.read].filter(file => !modified.has(file)).sort()
  return { readFiles: readOnly, modifiedFiles: [...modified].sort() }
}

/** Format tracked files as XML tags appended to a summary. */
export function formatFileOperations(readFiles: string[], modifiedFiles: string[]): string {
  const sections: string[] = []
  if (readFiles.length > 0) sections.push(`<read-files>\n${readFiles.join('\n')}\n</read-files>`)
  if (modifiedFiles.length > 0) sections.push(`<modified-files>\n${modifiedFiles.join('\n')}\n</modified-files>`)
  return sections.length === 0 ? '' : `\n\n${sections.join('\n\n')}`
}

// ============================================================================
// Summarization
// ============================================================================

/** Maximum characters kept from one tool result when serializing for a summary. */
export const TOOL_RESULT_MAX_CHARS = 2000

function truncateForSummary(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  return `${text.slice(0, maxChars)}\n\n[... ${text.length - maxChars} more characters truncated]`
}

/** Serialize messages to plain text so the summarizer does not continue them. */
export function serializeConversation(messages: Message[]): string {
  const parts: string[] = []
  for (const message of messages) {
    if (message.role === 'user') {
      const text = textOf(message)
      if (text) parts.push(`[User]: ${text}`)
      continue
    }
    if (message.role === 'assistant') {
      const thinking: string[] = []
      const toolCalls: string[] = []
      for (const block of message.content) {
        if (block.type === 'reasoning') thinking.push(block.text)
        if (block.type === 'tool-call') toolCalls.push(`${block.name}(${block.arguments})`)
      }
      const text = textOf(message)
      if (thinking.length > 0) parts.push(`[Assistant thinking]: ${thinking.join('\n')}`)
      if (text) parts.push(`[Assistant]: ${text}`)
      if (toolCalls.length > 0) parts.push(`[Assistant tool calls]: ${toolCalls.join('; ')}`)
      continue
    }
    if (message.role === 'tool') {
      const text = textOf(message)
      if (text) parts.push(`[Tool result]: ${truncateForSummary(text, TOOL_RESULT_MAX_CHARS)}`)
    }
  }
  return parts.join('\n\n')
}

function textOf(message: Message): string {
  return message.content
    .filter((block): block is TextBlock => block.type === 'text')
    .map(block => block.text)
    .join('')
}

// Prompt lines are intentionally long; splitting them would change whitespace.
// eslint-disable-next-line max-len
export const SUMMARIZATION_SYSTEM_PROMPT = `You are a context summarization assistant. Your task is to read a conversation between a user and an AI assistant, then produce a structured summary following the exact format specified.

Do NOT continue the conversation. Do NOT respond to any questions in the conversation. ONLY output the structured summary.`

// eslint-disable-next-line max-len
export const SUMMARIZATION_PROMPT = `The messages above are a conversation to summarize. Create a structured context checkpoint summary that another LLM will use to continue the work.

Use this EXACT format:

## Goal
[What is the user trying to accomplish? Can be multiple items if the session covers different tasks.]

## Constraints & Preferences
- [Any constraints, preferences, or requirements mentioned by user]
- [Or "(none)" if none were mentioned]

## Progress
### Done
- [x] [Completed tasks/changes]

### In Progress
- [ ] [Current work]

### Blocked
- [Issues preventing progress, if any]

## Key Decisions
- **[Decision]**: [Brief rationale]

## Next Steps
1. [Ordered list of what should happen next]

## Critical Context
- [Any data, examples, or references needed to continue]
- [Or "(none)" if not applicable]

Keep each section concise. Preserve exact file paths, function names, and error messages.`

// eslint-disable-next-line max-len
export const UPDATE_SUMMARIZATION_PROMPT = `The messages above are NEW conversation messages to incorporate into the existing summary provided in <previous-summary> tags.

Update the existing structured summary with new information. RULES:
- PRESERVE all existing information from the previous summary
- ADD new progress, decisions, and context from the new messages
- UPDATE the Progress section: move items from "In Progress" to "Done" when completed
- UPDATE "Next Steps" based on what was accomplished
- PRESERVE exact file paths, function names, and error messages
- If something is no longer relevant, you may remove it

Use this EXACT format:

## Goal
[Preserve existing goals, add new ones if the task expanded]

## Constraints & Preferences
- [Preserve existing, add new ones discovered]

## Progress
### Done
- [x] [Include previously done items AND newly completed items]

### In Progress
- [ ] [Current work - update based on progress]

### Blocked
- [Current blockers - remove if resolved]

## Key Decisions
- **[Decision]**: [Brief rationale] (preserve all previous, add new)

## Next Steps
1. [Update based on current state]

## Critical Context
- [Preserve important context, add new if needed]

Keep each section concise. Preserve exact file paths, function names, and error messages.`

/** Build the summarization prompt text for a set of messages. */
export function buildSummarizationPrompt(
  messages: Message[],
  options: { previousSummary?: string; customInstructions?: string } = {},
): string {
  let prompt = `<conversation>\n${serializeConversation(messages)}\n</conversation>\n\n`
  if (options.previousSummary) prompt += `<previous-summary>\n${options.previousSummary}\n</previous-summary>\n\n`
  prompt += options.previousSummary ? UPDATE_SUMMARIZATION_PROMPT : SUMMARIZATION_PROMPT
  if (options.customInstructions) prompt += `\n\nAdditional focus: ${options.customInstructions}`
  return prompt
}

/** Prepended to a generated branch summary so the model knows its provenance. */
export const BRANCH_SUMMARY_PREAMBLE = `The user explored a different conversation branch before returning here.
Summary of that exploration:

`

export const BRANCH_SUMMARY_PROMPT = `Create a structured summary of this conversation branch for context when returning later.

Use this EXACT format:

## Goal
[What was the user trying to accomplish in this branch?]

## Constraints & Preferences
- [Any constraints, preferences, or requirements mentioned]
- [Or "(none)" if none were mentioned]

## Progress
### Done
- [x] [Completed tasks/changes]

### In Progress
- [ ] [Work that was started but not finished]

### Blocked
- [Issues preventing progress, if any]

## Key Decisions
- **[Decision]**: [Brief rationale]

## Next Steps
1. [What should happen next to continue this work]

Keep each section concise. Preserve exact file paths, function names, and error messages.`

/** Build the branch-summarization prompt text for an abandoned path. */
export function buildBranchSummaryPrompt(
  messages: Message[],
  options: { customInstructions?: string } = {},
): string {
  let prompt = `<conversation>\n${serializeConversation(messages)}\n</conversation>\n\n${BRANCH_SUMMARY_PROMPT}`
  if (options.customInstructions) prompt += `\n\nAdditional focus: ${options.customInstructions}`
  return prompt
}
