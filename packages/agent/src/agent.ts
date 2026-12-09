/**
 * The concrete agent driver: one agent owns one session and drives turns
 * through model requests, streamed responses, tool execution, and durable
 * history. Every request is derived from the session log.
 *
 * @module @cordisjs/plugin-agent/agent
 */

import type { Context } from 'cordis'
import { BlockAssembler, createAssistantMessage, createToolResultMessage, createUserMessage } from './message.ts'
import { compactMessages, estimateContextTokens, estimateTokens } from './compaction.ts'
import { isContextOverflowError, isRetryableError, LlmError, LlmErrorCode } from './llm.ts'
import { joinPrompts } from './system-prompt.ts'
import { collectBranchEntries, type Session } from './session.ts'
import type {
  AgentOptions,
  AgentStats,
  AgentStatus,
  AssistantStreamFrame,
  BranchResult,
  BranchSummaryEntry,
  ContentBlock,
  FinishReason,
  GenerateOptions,
  Message,
  ModelPricing,
  StreamChunk,
  TokenUsage,
  ToolCallBlock,
  ToolResult,
  ToolResultBlock,
  TurnEndReason,
  UsageTotals,
} from './types.ts'

/** Default number of parallel-safe tool calls admitted at once. */
export const DEFAULT_MAX_PARALLEL_TOOL_CALLS = 10

/** Default per-attempt request timeout. */
export const DEFAULT_REQUEST_TIMEOUT_MS = 300_000

/** Upper bound for retry backoff, including provider `Retry-After` hints. */
const MAX_RETRY_DELAY_MS = 30_000

/**
 * One live agent. Input is queued in two ordered lists: `next-turn` input
 * opens a fresh turn, while `next-step` steering is claimed between steps.
 * Call {@link send} to enqueue a turn, {@link steer} to redirect the running
 * turn, and {@link cancel} to abort in-flight work.
 */
export class Agent {
  private readonly nextTurn: Message[] = []
  private readonly nextStep: Message[] = []
  private abort: AbortController | null = null
  private driver: Promise<void> | null = null
  private disposed = false
  private _status: AgentStatus = 'idle'
  private turn = 0
  private overflowRecoveryUsed = false
  private readonly usageTotals: UsageTotals = emptyUsageTotals()
  private readonly turnUsage: UsageTotals = emptyUsageTotals()
  private lastUsage: TokenUsage | undefined
  private modelCalls = 0
  private toolCalls = 0
  private retries = 0
  private compactions = 0

  constructor(
    private readonly ctx: Context,
    readonly session: Session,
    readonly options: AgentOptions,
  ) {
    for (const event of session.getBranch()) {
      if (event.type !== 'assistant/message' || !event.data?.usage) continue
      addUsage(this.usageTotals, event.data.usage as TokenUsage, options.pricing)
    }
    this.lastUsage = session.lastUsage()
  }

  /** Stable agent identity, equal to its session identity. */
  get id(): string {
    return this.session.id
  }

  get status(): AgentStatus {
    return this._status
  }

  /** Number of turns opened so far. */
  get turns(): number {
    return this.turn
  }

  /** Whether work is queued or in flight. */
  get pending(): boolean {
    return this.nextTurn.length > 0 || this.nextStep.length > 0
  }

  /** Counters and cumulative token/cost usage for this live agent. */
  get stats(): AgentStats {
    return {
      turns: this.turn,
      modelCalls: this.modelCalls,
      toolCalls: this.toolCalls,
      retries: this.retries,
      compactions: this.compactions,
      usage: { ...this.usageTotals },
      ...this.lastUsage === undefined ? {} : { lastUsage: this.lastUsage },
    }
  }

  /** Enqueue a user message and open a turn when idle. */
  send(input: string | ContentBlock[] | Message): void {
    if (this.disposed) throw new Error(`agent "${this.id}" is disposed`)
    this.nextTurn.push(toUserMessage(input))
    this.wake()
  }

  /** Enqueue a user message for the running turn's next step boundary. */
  steer(input: string | ContentBlock[] | Message): void {
    if (this.disposed) throw new Error(`agent "${this.id}" is disposed`)
    this.nextStep.push(toUserMessage(input))
    this.wake()
  }

  /** Abort in-flight work and drop queued input. */
  cancel(reason?: unknown): void {
    this.nextTurn.length = 0
    this.nextStep.length = 0
    this.abort?.abort(reason)
  }

  /** Resolve once no turn is running or queued. */
  async whenIdle(): Promise<void> {
    while (this.driver) {
      await this.driver
    }
  }

  /** Tear the agent down and release its session. */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.cancel(new Error('agent disposed'))
  }

  private setStatus(status: AgentStatus): void {
    if (status === this._status) return
    this._status = status
    this.ctx.emit('agent/status', this, status)
  }

  private wake(): void {
    if (this.driver || this.disposed) return
    if (this.nextTurn.length === 0) return
    this.driver = this.kick()
      .catch((error: unknown) => {
        this.ctx.emit('agent/error', this, error)
      })
      .finally(() => {
        this.driver = null
        this.wake()
      })
  }

  private async kick(): Promise<void> {
    while (!this.disposed && this.nextTurn.length > 0) {
      await this.runTurn()
    }
  }

  private async runTurn(): Promise<void> {
    const claimed = this.nextTurn.splice(0)
    const turn = ++this.turn
    this.overflowRecoveryUsed = false
    resetUsage(this.turnUsage)
    const abort = new AbortController()
    this.abort = abort
    this.setStatus('running')
    this.session.append('turn/start', { turn })
    this.ctx.emit('agent/turn-start', this, turn)

    let reason: TurnEndReason = 'completed'
    try {
      for (const message of claimed) {
        this.session.append('user/message', { turn, message })
      }

      let step = 0
      while (true) {
        abort.signal.throwIfAborted()
        if (this.budgetExceeded()) {
          reason = 'budget'
          break
        }
        step += 1
        this.session.append('step/start', { turn, step })
        this.ctx.emit('agent/step-start', this, turn, step)
        let message: Message | undefined
        let finish: FinishReason = 'stop'
        try {
          ({ message, finish } = await this.runStep(turn, step, abort.signal))
        } finally {
          this.session.append('step/end', { turn, step })
          this.ctx.emit('agent/step-end', this, turn, step)
        }
        if (finish === 'max-tokens') reason = 'max-tokens'
        else if (finish === 'aborted') reason = 'aborted'
        else if (finish === 'error') reason = 'error'
        if (this.budgetExceeded()) {
          reason = 'budget'
          break
        }

        const continuesTurn = finish === 'tool-calls' || finish === 'stop'
        const toolCalls = (message?.content ?? []).filter((block): block is ToolCallBlock => block.type === 'tool-call')
        if (toolCalls.length > 0 && continuesTurn) {
          abort.signal.throwIfAborted()
          await this.executeToolCalls(turn, step, toolCalls, abort.signal)
        }

        const steering = this.nextStep.splice(0)
        if (steering.length > 0) {
          for (const message of steering) {
            this.session.append('user/message', { turn, message })
          }
          continue
        }
        if (toolCalls.length > 0 && continuesTurn) continue
        break
      }
    } catch (error: unknown) {
      if (abort.signal.aborted) {
        reason = 'aborted'
      } else {
        reason = 'error'
        this.ctx.emit('agent/error', this, error)
      }
    } finally {
      this.session.append('turn/end', { turn, reason })
      this.ctx.emit('agent/turn-end', this, turn, reason)
      this.abort = null
      this.setStatus('idle')
    }
  }

  private buildRequest(signal: AbortSignal): GenerateOptions {
    const declared = this.ctx.tools.schemas()
    const tools = this.options.tools
      ? declared.filter(tool => this.options.tools!.includes(tool.name))
      : declared
    const system = this.renderSystem()
    const history = this.session.deriveMessages()
    const contextWindow = this.options.contextWindow ?? 0
    const toolsTokens = tools.length > 0 ? estimateTokens(JSON.stringify(tools)) : 0
    const reserved = (this.options.maxTokens ?? 0) + (system ? estimateTokens(system) : 0) + toolsTokens
    const budget = contextWindow > 0 ? contextWindow - reserved : 0
    const messages = compactMessages(history, budget)
    const proposed: GenerateOptions = {
      provider: this.options.provider ?? '',
      model: this.options.model ?? '',
      ...system === undefined ? {} : { system },
      messages,
      ...tools.length > 0 ? { tools } : {},
      ...this.options.temperature === undefined ? {} : { temperature: this.options.temperature },
      ...this.options.maxTokens === undefined ? {} : { maxTokens: this.options.maxTokens },
      signal,
    }
    const request = this.ctx.waterfall('agent/request', this, proposed, () => proposed)
    if (!request.provider || !request.model) {
      throw new Error(
        `agent "${this.id}" has no provider/model: set them on create(), in model.json, or via the agent/request waterfall`,
      )
    }
    return request
  }

  private async runStep(
    turn: number,
    step: number,
    signal: AbortSignal,
  ): Promise<{ message: Message | undefined; finish: FinishReason }> {
    await this.compactIfNeeded(signal)
    signal.throwIfAborted()
    const maxRetries = Math.max(0, this.options.maxRetries ?? 2)
    const retryDelay = Math.max(0, this.options.retryDelayMs ?? 250)
    const requestTimeoutMs = this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
    let attempt = 0

    while (true) {
      this.modelCalls += 1
      const attemptSignal = this.createAttemptSignal(signal, requestTimeoutMs)
      const assembler = new BlockAssembler()
      let index = 0
      let failure: unknown
      this.ctx.emit('agent/assistant-stream', this, { type: 'start', turn, step })
      try {
        const options = this.buildRequest(attemptSignal.signal)
        const stream = this.ctx.waterfall('llm/stream', options, () => this.ctx.llm.stream(options))
        for await (const chunk of this.watchStream(stream, attemptSignal.signal)) {
          if (attemptSignal.signal.aborted) break
          assembler.push(chunk)
          this.emitStreamFrame({ type: 'chunk', turn, step, index: index++, chunk })
        }
      } catch (error: unknown) {
        failure = error
      } finally {
        attemptSignal.cleanup()
      }

      this.trackUsage(assembler.usage)
      const aborted = signal.aborted
      const timedOut = attemptSignal.timedOut()
      if (timedOut && failure === undefined) {
        failure = new LlmError(
          `model request timed out after ${requestTimeoutMs}ms`,
          LlmErrorCode.TIMEOUT,
        )
      }

      const blocks = assembler.blocks()
      const finish = assembler.finish
      const overflow = !aborted && !timedOut
        && (finish === 'max-tokens' || isContextOverflowError(failure))

      if (overflow && !this.overflowRecoveryUsed) {
        this.overflowRecoveryUsed = true
        const reason: 'length' | 'context' = finish === 'max-tokens' ? 'length' : 'context'
        this.emitStreamFrame({ type: 'end', turn, step, outcome: 'abandoned' })
        const message = blocks.length > 0 ? createAssistantMessage(blocks) : undefined
        if (message) {
          const event = this.session.append('assistant/message', {
            turn,
            step,
            message,
            usage: assembler.usage,
          })
          const edit = { targetId: event.id, replacement: null }
          this.session.append('context_edit', edit)
          this.ctx.emit('agent/context-edit', this, edit)
        }
        this.ctx.emit('agent/overflow-recovery', this, reason)
        // Force a summary even if the estimate is below the normal threshold;
        // the provider just told us the request was too large.
        await this.compactIfNeeded(signal, true)
        attempt = 0
        signal.throwIfAborted()
        continue
      }

      const errored = failure !== undefined || finish === 'error'
      if (errored && !aborted) {
        this.emitStreamFrame({ type: 'end', turn, step, outcome: 'abandoned' })
        const terminal = failure ?? new Error(`model request for agent "${this.id}" failed`)
        if (blocks.length === 0 && attempt < maxRetries && isRetryableError(terminal)) {
          attempt += 1
          this.retries += 1
          await this.delay(this.retryWait(retryDelay, attempt, terminal), signal)
          continue
        }
        throw terminal
      }

      const message = blocks.length > 0 || !aborted ? createAssistantMessage(blocks) : undefined
      if (message) {
        this.session.append('assistant/message', { turn, step, message, usage: assembler.usage })
      }
      this.emitStreamFrame({ type: 'end', turn, step, outcome: 'committed' })
      return { message, finish: aborted ? 'aborted' : finish }
    }
  }

  private trackUsage(usage: TokenUsage | undefined): void {
    if (!usage) return
    this.lastUsage = usage
    addUsage(this.usageTotals, usage, this.options.pricing)
    addUsage(this.turnUsage, usage, this.options.pricing)
  }

  private budgetExceeded(): boolean {
    const turnLimit = this.options.maxTurnTokens ?? 0
    const sessionLimit = this.options.maxSessionTokens ?? 0
    return (turnLimit > 0 && this.turnUsage.totalTokens >= turnLimit)
      || (sessionLimit > 0 && this.usageTotals.totalTokens >= sessionLimit)
  }

  /**
   * Move the active branch to `targetId` (or the root when `null`).
   *
   * - `mode: 'continue'` (default) keeps the selected node: every entry up to and
   *   including it stays in context, so selecting an assistant answer continues
   *   the conversation from that answer. When the node is an assistant message
   *   with tool calls, the leaf advances through its tool results so the whole
   *   exchange is kept.
   * - `mode: 'edit'` is for user messages: the leaf moves to the message's
   *   parent and the text is returned for editing/resending.
   *
   * With `summarize`, the abandoned path is summarized and a durable
   * `branch_summary` is appended at the new position.
   */
  async branchFrom(
    targetId: string | null,
    options: { mode?: 'continue' | 'edit'; summarize?: boolean; customInstructions?: string; signal?: AbortSignal } = {},
  ): Promise<BranchResult> {
    if (this.status === 'running') throw new Error(`agent "${this.id}" is running; cancel before branching`)
    const target = targetId === null ? undefined : this.session.getEvent(targetId)
    if (targetId !== null && !target) throw new Error(`session entry "${targetId}" not found`)
    const mode = options.mode ?? 'continue'

    const oldLeafId = this.session.leafId
    if (targetId !== null && targetId === oldLeafId) {
      return { fromId: oldLeafId, targetId: oldLeafId, selectedId: targetId, mode, cancelled: true }
    }

    let newLeafId: string | null
    let editorText: string | undefined
    if (targetId === null) {
      newLeafId = null
    } else if (mode === 'edit' && target?.type === 'user/message') {
      newLeafId = target.parentId
      editorText = userText(target.data?.message)
    } else {
      newLeafId = advanceThroughToolResults(this.session, targetId)
    }

    const { entries } = collectBranchEntries(this.session, oldLeafId, newLeafId)
    let summary: Omit<BranchSummaryEntry, 'fromId'> | undefined
    if (options.summarize && entries.length > 0) {
      const compaction = this.ctx.get('compaction')
      if (!compaction || !this.options.provider || !this.options.model) {
        throw new Error('branch summarization requires a mounted CompactionService and a model')
      }
      try {
        summary = await compaction.summarizeBranch({
          session: this.session,
          entries,
          provider: this.options.provider,
          model: this.options.model,
          ...this.options.contextWindow === undefined ? {} : { contextWindow: this.options.contextWindow },
          ...options.customInstructions === undefined ? {} : { customInstructions: options.customInstructions },
          ...options.signal === undefined ? {} : { signal: options.signal },
        })
      } catch (error: unknown) {
        this.session.branch(newLeafId)
        const failed: BranchResult = {
          fromId: oldLeafId,
          targetId: newLeafId,
          selectedId: targetId ?? undefined,
          mode,
          ...editorText === undefined ? {} : { editorText },
        }
        this.ctx.emit('agent/branch-failed', this, error)
        this.ctx.emit('agent/branch', this, failed)
        return failed
      }
    }

    if (summary) this.session.branchWithSummary(newLeafId, summary)
    else this.session.branch(newLeafId)

    const result: BranchResult = {
      fromId: oldLeafId,
      targetId: newLeafId,
      mode,
      ...targetId === null ? {} : { selectedId: targetId },
      ...editorText === undefined ? {} : { editorText },
      ...summary === undefined ? {} : { summary: { ...summary, fromId: oldLeafId } },
    }
    this.ctx.emit('agent/branch', this, result)
    return result
  }

  /** The live system prompt for the configured agent options. */
  private renderSystem(): string | undefined {
    const shared = this.options.includeSystemPrompt === false ? undefined : this.ctx.get('systemPrompt')?.render()
    return joinPrompts(this.options.system, shared)
  }

  /**
   * Compact history before a model call when the projected context has crossed
   * the threshold. Runs only when the {@link CompactionService} plugin is
   * mounted; the request-time fallback trim in {@link buildRequest} still keeps
   * the window bounded when it is absent.
   */
  private async compactIfNeeded(signal: AbortSignal, force = false): Promise<void> {
    const compaction = this.ctx.get('compaction')
    if (!compaction || !this.options.provider || !this.options.model) return
    const contextWindow = this.options.contextWindow ?? 0
    if (contextWindow <= 0 && !force) return
    // Align the trigger with the request-time budget so the fallback trim in
    // buildRequest never drops history before a summary can replace it.
    const system = this.renderSystem()
    const reserved = (this.options.maxTokens ?? 0) + (system ? estimateTokens(system) : 0)
    const messages = this.session.deriveMessages()
    const tokensBefore = estimateContextTokens(messages, this.session.lastUsage()).tokens
    if (!force && !compaction.shouldCompact(tokensBefore, contextWindow, reserved)) return
    try {
      const entry = await compaction.compact({
        session: this.session,
        messages,
        tokensBefore,
        provider: this.options.provider,
        model: this.options.model,
        force,
        signal,
      })
      if (!entry) return
      this.compactions += 1
      this.session.append('compaction', entry)
      this.ctx.emit('agent/compaction', this, entry)
    } catch (error: unknown) {
      // A failed summary must not fail the turn; the fallback trim still applies.
      this.ctx.emit('agent/compaction-failed', this, error)
    }
  }

  /** Stop consuming even when an adapter ignores the abort signal. */
  private async* watchStream(
    stream: AsyncIterable<StreamChunk>,
    signal: AbortSignal,
  ): AsyncIterable<StreamChunk> {
    const iterator = stream[Symbol.asyncIterator]()
    let onAbort: (() => void) | undefined
    const aborted = new Promise<never>((_resolve, reject) => {
      if (signal.aborted) return reject(signal.reason)
      onAbort = () => reject(signal.reason)
      signal.addEventListener('abort', onAbort, { once: true })
    })
    try {
      while (true) {
        const result = await Promise.race([iterator.next(), aborted])
        if (result.done) return
        yield result.value
      }
    } finally {
      if (onAbort) signal.removeEventListener('abort', onAbort)
      try {
        // Do not await: a non-cooperative adapter may never settle its return.
        const closing = iterator.return?.()
        if (closing) Promise.resolve(closing).catch(() => {})
      } catch {
        // The adapter may already be torn down after an abort.
      }
    }
  }

  /** Combine the turn signal with a per-attempt timeout. */
  private createAttemptSignal(signal: AbortSignal, timeoutMs: number): {
    signal: AbortSignal
    cleanup: () => void
    timedOut: () => boolean
  } {
    if (timeoutMs <= 0) {
      return { signal, cleanup: () => {}, timedOut: () => false }
    }
    const controller = new AbortController()
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort(new LlmError(
        `model request timed out after ${timeoutMs}ms`,
        LlmErrorCode.TIMEOUT,
      ))
    }, timeoutMs)
    timer.unref?.()
    const onAbort = () => controller.abort(signal.reason)
    if (signal.aborted) onAbort()
    else signal.addEventListener('abort', onAbort, { once: true })
    return {
      signal: controller.signal,
      cleanup: () => {
        clearTimeout(timer)
        signal.removeEventListener('abort', onAbort)
      },
      timedOut: () => timedOut,
    }
  }

  /** Exponential backoff, honoring a provider `Retry-After` hint. */
  private retryWait(baseMs: number, attempt: number, error: unknown): number {
    if (error instanceof LlmError && error.retryAfterMs !== undefined) {
      return Math.min(MAX_RETRY_DELAY_MS, Math.max(0, error.retryAfterMs))
    }
    return Math.min(MAX_RETRY_DELAY_MS, Math.max(0, baseMs) * 2 ** Math.max(0, attempt - 1))
  }

  private delay(ms: number, signal: AbortSignal): Promise<void> {
    if (ms <= 0) return signal.aborted ? Promise.reject(signal.reason) : Promise.resolve()
    return new Promise((resolve, reject) => {
      if (signal.aborted) return reject(signal.reason)
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', onAbort)
        resolve()
      }, ms)
      const onAbort = () => {
        clearTimeout(timer)
        reject(signal.reason)
      }
      signal.addEventListener('abort', onAbort, { once: true })
    })
  }

  private emitStreamFrame(frame: AssistantStreamFrame): void {
    this.ctx.emit('agent/assistant-stream', this, frame)
  }

  /** Exclusive calls form barriers; parallel-safe runs share a bounded pool. */
  private async executeToolCalls(
    turn: number,
    step: number,
    calls: ToolCallBlock[],
    signal: AbortSignal,
  ): Promise<void> {
    let index = 0
    while (index < calls.length) {
      if (this.ctx.tools.isParallel(calls[index].name)) {
        const group: ToolCallBlock[] = []
        while (index < calls.length && this.ctx.tools.isParallel(calls[index].name)) {
          group.push(calls[index++])
        }
        await this.runParallel(turn, step, group, signal)
      } else {
        const call = calls[index++]
        const result = await this.dispatch(call, signal)
        this.commit(turn, step, call, result)
      }
    }
  }

  private async runParallel(
    turn: number,
    step: number,
    group: ToolCallBlock[],
    signal: AbortSignal,
  ): Promise<void> {
    const limit = Math.max(1, this.options.maxParallelToolCalls ?? DEFAULT_MAX_PARALLEL_TOOL_CALLS)
    const results: ToolResult[] = new Array(group.length)
    let next = 0
    const worker = async (): Promise<void> => {
      while (true) {
        const current = next++
        if (current >= group.length) return
        if (signal.aborted) return
        results[current] = await this.dispatch(group[current], signal)
      }
    }
    await Promise.all(Array.from({ length: Math.min(limit, group.length) }, worker))
    for (let i = 0; i < group.length; i++) {
      const result = results[i]
      if (result === undefined) {
        this.commit(turn, step, group[i], {
          content: 'Error: tool call aborted before dispatch',
          isError: true,
        })
      } else {
        this.commit(turn, step, group[i], result)
      }
    }
  }

  private dispatch(call: ToolCallBlock, signal: AbortSignal): Promise<ToolResult> {
    this.toolCalls += 1
    this.ctx.emit('agent/tool-call', this, call)
    return this.ctx.tools.execute(call, {
      agent: this,
      signal,
      callId: call.id,
      ...this.options.cwd === undefined ? {} : { cwd: this.options.cwd },
    })
  }

  private commit(turn: number, step: number, call: ToolCallBlock, result: ToolResult): void {
    const message = createToolResultMessage(call.id, call.name, result)
    this.session.append('tool/result', { turn, step, message })
    this.ctx.emit('agent/tool-result', this, message.content[0] as ToolResultBlock)
  }
}

function emptyUsageTotals(): UsageTotals {
  return { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0 }
}

function resetUsage(target: UsageTotals): void {
  target.inputTokens = 0
  target.outputTokens = 0
  target.cacheReadTokens = 0
  target.cacheWriteTokens = 0
  target.totalTokens = 0
  delete target.cost
}

function addUsage(target: UsageTotals, usage: TokenUsage, pricing?: ModelPricing): void {
  target.inputTokens += usage.inputTokens ?? 0
  target.outputTokens += usage.outputTokens ?? 0
  target.cacheReadTokens += usage.cacheReadTokens ?? 0
  target.cacheWriteTokens += usage.cacheWriteTokens ?? 0
  target.totalTokens += usage.totalTokens
    ?? (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0) + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0)
  const cost = usageCost(usage, pricing)
  if (cost !== undefined) target.cost = (target.cost ?? 0) + cost
}

function usageCost(usage: TokenUsage, pricing?: ModelPricing): number | undefined {
  if (!pricing) return undefined
  const cost = (usage.inputTokens ?? 0) / 1_000_000 * (pricing.inputPerMillion ?? 0)
    + (usage.outputTokens ?? 0) / 1_000_000 * (pricing.outputPerMillion ?? 0)
    + (usage.cacheReadTokens ?? 0) / 1_000_000 * (pricing.cacheReadPerMillion ?? 0)
    + (usage.cacheWriteTokens ?? 0) / 1_000_000 * (pricing.cacheWritePerMillion ?? 0)
  return cost > 0 ? cost : 0
}

function toUserMessage(input: string | ContentBlock[] | Message): Message {
  if (typeof input === 'string' || Array.isArray(input)) return createUserMessage(input)
  return input
}

/** Concatenated text of a user message, used when a branch returns it to the editor. */
function userText(message: Message | undefined): string | undefined {
  if (!message) return undefined
  return message.content
    .filter(block => block.type === 'text')
    .map(block => (block as { text: string }).text)
    .join('')
}

/**
 * When continuing from an assistant message that requested tools, follow the
 * contiguous tool-result chain so the whole exchange stays in context.
 */
function advanceThroughToolResults(session: Session, id: string): string {
  const event = session.getEvent(id)
  if (!event || event.type !== 'assistant/message') return id
  const message = event.data?.message as Message | undefined
  if (!message?.content.some(block => block.type === 'tool-call')) return id
  let cursor = id
  while (true) {
    const children = session.getChildren(cursor)
    if (children.length !== 1 || children[0].type !== 'tool/result') break
    cursor = children[0].id
  }
  return cursor
}
