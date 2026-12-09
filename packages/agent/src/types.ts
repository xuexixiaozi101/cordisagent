/**
 * Core vocabulary for the agent loop: messages, content blocks, model
 * streaming, tool declarations, and the typed inter-plugin event map.
 *
 * @module @cordisjs/plugin-agent/types
 */

import type { Agent } from './agent.ts'
import type { LlmService } from './llm.ts'
import type { ToolsService } from './tools.ts'
import type { Session, SessionEvent, SessionService } from './session.ts'
import type { AgentService } from './agents.ts'
import type { SettingsService } from './settings.ts'
import type { SystemPromptService } from './system-prompt.ts'
import type { CompactionService } from './compaction-service.ts'
import type { TeamService } from './team.ts'
import type { SkillsService } from './skills.ts'
import type { TeamMessage, TeamSnapshot } from './team-types.ts'

declare module 'cordis' {
  interface Context {
    llm: LlmService
    tools: ToolsService
    sessions: SessionService
    agents: AgentService
    settings: SettingsService
    systemPrompt: SystemPromptService
    compaction: CompactionService
    team: TeamService
    skills: SkillsService
  }

  interface Events {
    /** One durable event was appended to a session log. */
    'session/event'(session: Session, event: SessionEvent): void
    /** A session was created or restored. */
    'session/created'(session: Session): void
    /** An agent became live. */
    'agent/created'(agent: Agent): void
    /** An agent was torn down. */
    'agent/disposed'(agent: Agent): void
    /** An agent's externally visible status changed. */
    'agent/status'(agent: Agent, status: AgentStatus): void
    /** A durable turn opened. */
    'agent/turn-start'(agent: Agent, turn: number): void
    /** A durable turn closed with its outcome. */
    'agent/turn-end'(agent: Agent, turn: number, reason: TurnEndReason): void
    /** A durable step opened. */
    'agent/step-start'(agent: Agent, turn: number, step: number): void
    /** A durable step closed. */
    'agent/step-end'(agent: Agent, turn: number, step: number): void
    /**
     * Resolve the config of the next model request. Listeners mutate the
     * proposed options and delegate with `next()`. @mode waterfall
     */
    'agent/request'(agent: Agent, options: GenerateOptions, next: () => GenerateOptions): GenerateOptions
    /** Process-local assistant stream framing. */
    'agent/assistant-stream'(agent: Agent, frame: AssistantStreamFrame): void
    /** A model tool call is about to dispatch. */
    'agent/tool-call'(agent: Agent, call: ToolCallBlock): void
    /** A tool result was committed. */
    'agent/tool-result'(agent: Agent, block: ToolResultBlock): void
    /** Older history was compacted into a durable checkpoint. */
    'agent/compaction'(agent: Agent, entry: CompactionEntry): void
    /** Automatic compaction failed; the turn continues under the fallback trim. */
    'agent/compaction-failed'(agent: Agent, error: unknown): void
    /** A failed model attempt was omitted from future model context. */
    'agent/context-edit'(agent: Agent, entry: ContextEditEntry): void
    /** The agent recovered from a length stop or context-overflow error once. */
    'agent/overflow-recovery'(agent: Agent, reason: 'length' | 'context'): void
    /** The active branch moved to a different point in the session tree. */
    'agent/branch'(agent: Agent, result: BranchResult): void
    /** A branch could not be summarized; the leaf moved without a summary. */
    'agent/branch-failed'(agent: Agent, error: unknown): void
    /** Teammate team state changed; re-render any status UI. */
    'team/change'(snapshot: TeamSnapshot): void
    /** One teammate message was routed. */
    'team/message'(message: TeamMessage): void
    /** A driver-level failure escaped the turn boundary. */
    'agent/error'(agent: Agent, error: unknown): void
    /**
     * Resolve the stream consumed by one model call. The last listener's
     * `next()` delegates to the registered adapter. @mode waterfall
     */
    'llm/stream'(options: GenerateOptions, next: () => AsyncIterable<StreamChunk>): AsyncIterable<StreamChunk>
    /**
     * Observe or short-circuit one tool dispatch. Returning a result replaces
     * execution; returning `undefined` delegates. @mode serial
     */
    'tools/pre-execute'(input: ToolExecutionInput): ToolResult | undefined | void
    /** A tool dispatch settled. @mode emit */
    'tools/result'(input: ToolExecutionInput, result: ToolResult): void
  }
}

/** One block of model- or user-authored content. */
export type ContentBlock = TextBlock | ReasoningBlock | ImageBlock | ToolCallBlock | ToolResultBlock

export interface TextBlock {
  type: 'text'
  text: string
}

export interface ReasoningBlock {
  type: 'reasoning'
  text: string
}

/** Optional provider detail hint for an image block. */
export type ImageDetail = 'auto' | 'low' | 'high'

/** An image content block, carrying either base64 bytes or a URL/data URI. */
export interface ImageBlock {
  type: 'image'
  /** MIME type such as `image/png`, `image/jpeg`, `image/webp`, or `image/gif`. */
  mimeType: string
  /** Base64-encoded image bytes without a `data:` prefix. */
  data?: string
  /** Remote HTTP(S) URL or `data:` URI. */
  url?: string
  /** Optional provider detail level (`auto`, `low`, or `high`). */
  detail?: ImageDetail
}

/** A tool invocation requested by the model; `arguments` stays raw JSON. */
export interface ToolCallBlock {
  type: 'tool-call'
  id: string
  name: string
  arguments: string
}

/** The committed outcome of one tool invocation. */
export interface ToolResultBlock {
  type: 'tool-result'
  id: string
  name: string
  content: string
  images?: ImageBlock[]
  isError?: boolean
}

/** Conversation role of one message. */
export type MessageRole = 'system' | 'user' | 'assistant' | 'tool'

/** One durable conversation message. */
export interface Message {
  id: string
  role: MessageRole
  content: ContentBlock[]
}

/** Optional provider pricing, in currency units per million tokens. */
export interface ModelPricing {
  inputPerMillion?: number
  outputPerMillion?: number
  cacheReadPerMillion?: number
  cacheWritePerMillion?: number
}

/** Token accounting for one model call. */
export interface TokenUsage {
  inputTokens: number
  outputTokens: number
  totalTokens?: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
}

/** Why a model response stopped. */
export type FinishReason = 'stop' | 'tool-calls' | 'max-tokens' | 'aborted' | 'error'

/** Cumulative token and optional cost accounting for one agent. */
export interface UsageTotals {
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  totalTokens: number
  cost?: number
}

/** Observable counters and usage for one live agent. */
export interface AgentStats {
  turns: number
  modelCalls: number
  toolCalls: number
  retries: number
  compactions: number
  usage: UsageTotals
  lastUsage?: TokenUsage
}

/** Raw streaming protocol emitted by an adapter. */
export type StreamChunk =
  | { type: 'text-delta'; index: number; text: string }
  | { type: 'reasoning-delta'; index: number; text: string }
  | { type: 'tool-call-delta'; index: number; id: string; name?: string; argumentsDelta: string }
  | { type: 'usage'; usage: TokenUsage }
  | { type: 'finish'; reason: FinishReason; error?: string }

/** JSON-schema description of a model-facing tool. */
export interface ToolSchema {
  name: string
  description: string
  parameters: Record<string, unknown>
}

/** A fully assembled model request. */
export interface GenerateOptions {
  provider: string
  model: string
  /** System prompt; the loop sends it as the provider's system slot. */
  system?: string
  /** Ordered conversation messages the model sees. */
  messages: Message[]
  /** Visible tool declarations. */
  tools?: ToolSchema[]
  temperature?: number
  maxTokens?: number
  signal?: AbortSignal
}

/** Adapter seam: translate one request into a chunk stream. */
export interface LlmAdapter {
  stream(options: GenerateOptions): AsyncIterable<StreamChunk>
}

/** Live identity and cancellation passed to one tool dispatch. */
export interface ToolCallContext {
  agent: Agent
  signal: AbortSignal
  callId: string
  /** Agent-level working directory override for this dispatch. */
  cwd?: string
}

/** Input resolved for one tool dispatch. */
export interface ToolExecutionInput extends ToolCallContext {
  name: string
  arguments: unknown
}

/** Outcome of one tool dispatch. */
export interface ToolResult {
  content: string
  /** Optional images returned alongside the text result (for example from `read`). */
  images?: ImageBlock[]
  isError?: boolean
}

/** A model-facing capability. */
export interface ToolDefinition {
  name: string
  description: string
  parameters: Record<string, unknown>
  /**
   * Whether this call may overlap adjacent parallel-safe calls. Exclusive
   * calls (the default) act as ordering barriers.
   */
  parallel?: boolean
  execute(args: unknown, context: ToolCallContext): ToolResult | Promise<ToolResult>
}

/** Live status of an agent. */
export type AgentStatus = 'idle' | 'running'

/** Durable outcome of a turn. */
export type TurnEndReason = 'completed' | 'max-tokens' | 'budget' | 'aborted' | 'error'

/**
 * A durable compaction checkpoint appended to a session. `deriveMessages`
 * projects it as one user message holding the summary, followed by the messages
 * from `firstKeptMessageId` onward.
 */
export interface CompactionEntry {
  summary: string
  /** Id of the first message kept after the checkpoint, or `null` for none. */
  firstKeptMessageId: string | null
  tokensBefore: number
  /** Estimated tokens of the projected context after compaction. */
  tokensAfter?: number
  readFiles: string[]
  modifiedFiles: string[]
  provider?: string
  model?: string
  usage?: TokenUsage
}

/**
 * A durable omission of one earlier session entry. The raw history is kept;
 * only the model projection drops the target. Used to remove a failed attempt
 * before retrying after a context overflow or length stop.
 */
export interface ContextEditEntry {
  /** Event id of the entry to omit from future model context. */
  targetId: string
  /** `null` means omit; reserved for content replacements in a later version. */
  replacement: null
}

/**
 * A durable branch-navigation checkpoint. Appended when the leaf moves to a
 * different point in the session tree and the abandoned path was summarized.
 * `deriveMessages` projects it as one user message holding the summary.
 */
export interface BranchSummaryEntry {
  summary: string
  /** Id of the entry the branch was left from, or `null` for the first branch. */
  fromId: string | null
  readFiles: string[]
  modifiedFiles: string[]
  provider?: string
  model?: string
  usage?: TokenUsage
}

/** Outcome of moving the active branch. */
export interface BranchResult {
  /** Leaf the branch was left from. */
  fromId: string | null
  /** New leaf id; `null` means before the first entry. */
  targetId: string | null
  /** Event id that was selected in the tree, when applicable. */
  selectedId?: string
  /** How the selection was interpreted. */
  mode: 'continue' | 'edit'
  /** The user message moved into the editor when re-editing a user turn. */
  editorText?: string
  /** Summary appended at the new position, when summarization ran. */
  summary?: BranchSummaryEntry
  /** True when the leaf moved without summarizing the abandoned path. */
  cancelled?: boolean
}

/** Process-local framing of one assistant stream attempt. */
export interface AssistantStreamFrame {
  type: 'start' | 'chunk' | 'end'
  turn: number
  step: number
  index?: number
  chunk?: StreamChunk
  outcome?: 'committed' | 'abandoned'
}

/** Options accepted by {@link AgentService.create}. */
export interface AgentOptions {
  /** Provider route; defaults to the loaded model profile. */
  provider?: string
  /** Model id; defaults to the loaded model profile. */
  model?: string
  system?: string
  temperature?: number
  /** Per-request output-token cap; defaults to the loaded model profile. */
  maxTokens?: number
  /** Context window used for compaction; defaults to the loaded model profile. */
  contextWindow?: number
  /** Working directory for built-in tools; defaults to the tool plugin's cwd. */
  cwd?: string
  /**
   * Tool-name allowlist visible to this agent. When set, only these tools are
   * declared to the model; omitted exposes every registered tool. Teammate
   * workers use this to hide lead-only team tools.
   */
  tools?: string[]
  /**
   * Whether to prepend the shared system-prompt sections. Default `true`;
   * teammate workers disable it so only their role prompt is sent.
   */
  includeSystemPrompt?: boolean
  /** Parallel-safe tool calls admitted at once; `1` is serial. Default 10. */
  maxParallelToolCalls?: number
  /** Retries for a model call that failed before producing content. Default 2. */
  maxRetries?: number
  /** Base backoff between retries in milliseconds. Default 250. */
  retryDelayMs?: number
  /** Per-attempt request timeout in milliseconds; `0` disables it. Default 300000. */
  requestTimeoutMs?: number
  /** Stop a turn once its input+output+cache tokens exceed this value. `0` disables. */
  maxTurnTokens?: number
  /** Stop a session once cumulative tokens exceed this value. `0` disables. */
  maxSessionTokens?: number
  /** Optional pricing used by {@link Agent.stats}; does not affect requests. */
  pricing?: ModelPricing
}

export interface CreateAgentOptions extends AgentOptions {
  /** Reuse an existing session instead of minting one. */
  session?: Session
  /** Stable identity; a fresh id is minted when omitted. */
  sessionId?: string
}
