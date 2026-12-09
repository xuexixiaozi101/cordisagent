/**
 * Session log with a tree structure. The log is the source of the context a
 * model sees: {@link Session.deriveMessages} projects model history from the
 * path between the current leaf and the root. Every entry carries `id` and
 * `parentId`, so branching only moves a leaf pointer while the log stays
 * append-only. When a store is attached, every committed event is persisted
 * synchronously.
 *
 * @module @cordisjs/plugin-agent/session
 */

import { Context, Service } from 'cordis'
import {
  createBranchSummaryMessage,
  createCompactionSummaryMessage,
  createId,
} from './message.ts'
import { SessionStore } from './persistence.ts'
import type { SessionSummary } from './persistence.ts'
import type { BranchSummaryEntry, Message, TokenUsage } from './types.ts'

/** One durable fact in a session's append-only, tree-structured log. */
export interface SessionEvent<T = any> {
  /** Stable identity, unique within the session. */
  id: string
  /** Parent entry id; `null` for a root entry. */
  parentId: string | null
  /** Monotonic insertion sequence within one session, starting at 0. */
  seq: number
  type: string
  data: T
  time: number
}

/** Persistence hook invoked after one event commits. */
export type PersistEvent = (event: SessionEvent) => void

/** One node of the session tree, for tree views. */
export interface SessionTreeNode {
  event: SessionEvent
  children: SessionTreeNode[]
}

/** One selectable point in a session, exposed to branch pickers. */
export interface BranchPoint {
  /** Event id of the user message. */
  id: string
  /** Parent of the message, i.e. the leaf to move to when re-editing it. */
  parentId: string | null
  messageId: string
  preview: string
  turn?: number
  time: number
  /** Whether this point lies on the currently active branch. */
  onActiveBranch: boolean
}

function messageText(message: Message | undefined): string {
  if (!message) return ''
  const text = message.content
    .filter(block => block.type === 'text')
    .map(block => (block as { text: string }).text)
    .join('')
    .trim()
  if (text) return text
  const images = message.content.filter(block => block.type === 'image').length
  if (images === 1) return '[image]'
  if (images > 1) return `[${images} images]`
  return ''
}

/** A session: one durable conversation identity plus its tree of events. */
export class Session {
  private _seq = 0
  private _events: SessionEvent[] = []
  private readonly _byId = new Map<string, SessionEvent>()
  private _leafId: string | null = null

  constructor(
    private readonly ctx: Context,
    readonly id: string,
    private readonly persist?: PersistEvent,
  ) {}

  /** Every event ever committed, in insertion order. */
  get events(): readonly SessionEvent[] {
    return this._events
  }

  /** Identity of the current leaf (the tip of the active branch). */
  get leafId(): string | null {
    return this._leafId
  }

  /**
   * Append one durable fact as a child of `parentId` (default: the current
   * leaf), persist it, broadcast it, advance the leaf, and return it.
   */
  append<T>(type: string, data: T, options: { parentId?: string | null } = {}): SessionEvent<T> {
    const event: SessionEvent<T> = {
      id: createId('entry'),
      parentId: options.parentId !== undefined ? options.parentId : this._leafId,
      seq: this._seq++,
      type,
      data,
      time: Date.now(),
    }
    this._events.push(event)
    this._byId.set(event.id, event)
    this._leafId = event.id
    this.persist?.(event)
    this.ctx.emit('session/event', this, event)
    return event
  }

  /** Replay persisted events, migrating legacy linear logs that lack ids. */
  restore(events: SessionEvent[]): void {
    const migrated: SessionEvent[] = []
    let previous: string | null = null
    for (const raw of events) {
      const id = raw.id ?? `entry-${raw.seq}`
      const parentId = raw.parentId !== undefined ? raw.parentId : previous
      migrated.push({ ...raw, id, parentId })
      previous = id
    }
    this._events = migrated
    this._byId.clear()
    for (const event of migrated) this._byId.set(event.id, event)
    this._seq = migrated.reduce((max, event) => Math.max(max, event.seq + 1), 0)
    this._leafId = migrated.at(-1)?.id ?? null
  }

  getEvent(id: string): SessionEvent | undefined {
    return this._byId.get(id)
  }

  /** Direct children of an entry (or of the virtual root when `parentId` is null). */
  getChildren(parentId: string | null): SessionEvent[] {
    return this._events.filter(event => event.parentId === parentId)
  }

  /** The whole tree as nested nodes, roots first, in insertion order. */
  getTree(): SessionTreeNode[] {
    const byParent = new Map<string | null, SessionEvent[]>()
    for (const event of this._events) {
      const list = byParent.get(event.parentId) ?? []
      list.push(event)
      byParent.set(event.parentId, list)
    }
    const build = (parentId: string | null): SessionTreeNode[] =>
      (byParent.get(parentId) ?? []).map(event => ({ event, children: build(event.id) }))
    return build(null)
  }

  /**
   * Walk from `fromId` (default: the current leaf) to the root and return the
   * path in chronological, root-first order.
   */
  getBranch(fromId?: string | null): SessionEvent[] {
    const start = fromId === undefined ? this._leafId : fromId
    const path: SessionEvent[] = []
    let current = start ? this._byId.get(start) : undefined
    while (current) {
      path.push(current)
      current = current.parentId ? this._byId.get(current.parentId) : undefined
    }
    path.reverse()
    return path
  }

  /**
   * Move the leaf to an existing entry (`null` resets to before the first
   * entry) and persist the navigation as a `session/leaf` marker. The next
   * {@link append} becomes a child of the new leaf, forming a branch; no
   * existing entry is modified or deleted. A marker is ignored by projection,
   * so a branch survives a restart even without a following message.
   */
  branch(targetId: string | null): void {
    if (targetId !== null && !this._byId.has(targetId)) {
      throw new Error(`session entry "${targetId}" not found`)
    }
    this._leafId = targetId
    this.append('session/leaf', { targetId })
  }

  /**
   * Navigate to `targetId` and record a summary of the branch being left.
   * Returns the new `branch_summary` event.
   */
  branchWithSummary(targetId: string | null, entry: Omit<BranchSummaryEntry, 'fromId'>): SessionEvent<BranchSummaryEntry> {
    const fromId = this._leafId
    if (targetId !== null && !this._byId.has(targetId)) {
      throw new Error(`session entry "${targetId}" not found`)
    }
    this._leafId = targetId
    return this.append('branch_summary', { ...entry, fromId })
  }

  /** Every user message in insertion order, for branch pickers. */
  branchPoints(): BranchPoint[] {
    const active = new Set(this.getBranch().map(event => event.id))
    const points: BranchPoint[] = []
    for (const event of this._events) {
      if (event.type !== 'user/message') continue
      const message = event.data?.message as Message | undefined
      points.push({
        id: event.id,
        parentId: event.parentId,
        messageId: message?.id ?? '',
        preview: messageText(message),
        ...event.data?.turn === undefined ? {} : { turn: event.data.turn as number },
        time: event.time,
        onActiveBranch: active.has(event.id),
      })
    }
    return points
  }

  /**
   * Project model history from the current (or given) branch. Only conversational
   * roles are derived; system prompts travel beside the request. The latest
   * `compaction` checkpoint resets history at its kept boundary, and every
   * `branch_summary` on the path contributes one exploration summary.
   *
   * Dangling tool calls and orphaned tool results left by a branch cut are
   * dropped so the projection is always a valid provider transcript.
   */
  deriveMessages(fromId?: string | null): Message[] {
    return this.messagesForEvents(this.buildContextPath(this.getBranch(fromId)))
  }

  /** Convert a raw event list to model messages (branch/compaction/edit aware). */
  messagesForEvents(events: SessionEvent[]): Message[] {
    const omitted = new Set<string>()
    for (const event of events) {
      if (event.type === 'context_edit' && event.data?.targetId) {
        omitted.add(event.data.targetId as string)
      }
    }

    const messages: Message[] = []
    for (const event of events) {
      if (omitted.has(event.id)) continue
      switch (event.type) {
        case 'user/message':
        case 'assistant/message':
        case 'tool/result':
          if (event.data?.message) messages.push(event.data.message as Message)
          break
        case 'branch_summary':
          messages.push(createBranchSummaryMessage(event.data.summary as string, event.data.fromId as string | null))
          break
        case 'compaction':
          messages.push(
            createCompactionSummaryMessage(event.data.summary as string, event.data.tokensBefore as number),
          )
          break
      }
    }
    return pairToolMessages(messages)
  }

  /**
   * The compaction-aware subset of a branch path. Finds the latest compaction
   * and keeps only entries at or after its `firstKeptMessageId`, with the
   * checkpoint moved to the front.
   */
  private buildContextPath(path: SessionEvent[]): SessionEvent[] {
    let compactionIndex = -1
    for (let i = 0; i < path.length; i++) {
      if (path[i].type === 'compaction') compactionIndex = i
    }
    if (compactionIndex < 0) return path

    const checkpoint = path[compactionIndex]
    const keptId = checkpoint.data?.firstKeptMessageId as string | null | undefined
    const context: SessionEvent[] = [checkpoint]
    let found = keptId == null
    for (let i = 0; i < compactionIndex; i++) {
      const event = path[i]
      if (!found && matchesKeptId(event, keptId)) found = true
      if (found) context.push(event)
    }
    context.push(...path.slice(compactionIndex + 1))
    return context
  }

  /** Usage from the latest assistant message still visible on the active branch. */
  lastUsage(): TokenUsage | undefined {
    const path = this.getBranch()
    const omitted = new Set<string>()
    for (const event of path) {
      if (event.type === 'context_edit' && event.data?.targetId) omitted.add(event.data.targetId as string)
    }
    for (let i = path.length - 1; i >= 0; i--) {
      const event = path[i]
      if (omitted.has(event.id)) continue
      if (event.type === 'assistant/message' && event.data?.usage) return event.data.usage as TokenUsage
    }
    return undefined
  }

  /** User-facing session name; the latest `session_info` entry wins. */
  name(): string | undefined {
    for (let i = this._events.length - 1; i >= 0; i--) {
      const event = this._events[i]
      if (event.type !== 'session_info') continue
      const name = String(event.data?.name ?? '').trim()
      return name || undefined
    }
    return undefined
  }

  /** Set or clear the session name; persisted as a durable event. */
  setName(name: string | null): SessionEvent {
    const normalized = name?.trim() ?? ''
    if (normalized.length > 200) throw new Error('session name is too long (max 200 characters)')
    return this.append('session_info', { name: normalized || null })
  }

  /** Labels attached to entries, latest label per target wins. */
  labels(): Map<string, string> {
    const labels = new Map<string, string>()
    for (const event of this._events) {
      if (event.type !== 'label') continue
      const target = String(event.data?.targetId ?? '')
      if (!target) continue
      const label = String(event.data?.label ?? '').trim()
      if (label) labels.set(target, label)
      else labels.delete(target)
    }
    return labels
  }

  /** Set or clear a label on an existing entry, without moving the leaf. */
  setLabel(targetId: string, label: string | null): SessionEvent {
    if (!this._byId.has(targetId)) throw new Error(`session entry "${targetId}" not found`)
    const normalized = label?.trim() ?? ''
    if (normalized.length > 200) throw new Error('label is too long (max 200 characters)')
    return this.append('label', { targetId, label: normalized || null })
  }

  /** Summary of the latest compaction checkpoint on the active branch. */
  lastCompactionSummary(): string | undefined {
    const path = this.getBranch()
    for (let i = path.length - 1; i >= 0; i--) {
      if (path[i].type === 'compaction') return path[i].data?.summary as string | undefined
    }
    return undefined
  }
}

function matchesKeptId(event: SessionEvent, keptId: string | null | undefined): boolean {
  if (keptId == null) return true
  if (event.id === keptId) return true
  return (event.data?.message as Message | undefined)?.id === keptId
}

/**
 * Drop tool calls without a result and tool results without a call, as can
 * happen when a branch is cut in the middle of a tool exchange.
 */
export function pairToolMessages(messages: Message[]): Message[] {
  const callIds = new Set<string>()
  for (const message of messages) {
    if (message.role !== 'assistant') continue
    for (const block of message.content) {
      if (block.type === 'tool-call') callIds.add(block.id)
    }
  }
  const resultIds = new Set<string>()
  for (const message of messages) {
    if (message.role !== 'tool') continue
    for (const block of message.content) {
      if (block.type === 'tool-result' && callIds.has(block.id)) resultIds.add(block.id)
    }
  }
  const projected: Message[] = []
  for (const message of messages) {
    if (message.role === 'assistant') {
      const content = message.content.filter(block => block.type !== 'tool-call' || resultIds.has(block.id))
      if (content.length > 0) projected.push(content.length === message.content.length ? message : { ...message, content })
      continue
    }
    if (message.role === 'tool') {
      const content = message.content.filter(block => block.type !== 'tool-result' || resultIds.has(block.id))
      if (content.length > 0) projected.push(content.length === message.content.length ? message : { ...message, content })
      continue
    }
    projected.push(message)
  }
  return projected
}

/**
 * Collect the entries to summarize when moving from `oldLeafId` to `targetId`:
 * the abandoned path from the old leaf back to the deepest common ancestor with
 * the target, in chronological order. Does not stop at compaction boundaries.
 */
export function collectBranchEntries(
  session: Session,
  oldLeafId: string | null,
  targetId: string | null,
): { entries: SessionEvent[]; commonAncestorId: string | null } {
  if (!oldLeafId) return { entries: [], commonAncestorId: null }
  const oldPath = new Set(session.getBranch(oldLeafId).map(event => event.id))
  const targetPath = targetId ? session.getBranch(targetId) : []

  let commonAncestorId: string | null = null
  for (let i = targetPath.length - 1; i >= 0; i--) {
    if (oldPath.has(targetPath[i].id)) {
      commonAncestorId = targetPath[i].id
      break
    }
  }

  const entries: SessionEvent[] = []
  let current: string | null = oldLeafId
  while (current && current !== commonAncestorId) {
    const entry = session.getEvent(current)
    if (!entry) break
    entries.push(entry)
    current = entry.parentId
  }
  entries.reverse()
  return { entries, commonAncestorId }
}

/** Registry and lifecycle owner for sessions, optionally file-backed. */
export class SessionService extends Service {
  private readonly sessions = new Map<string, Session>()
  readonly store: SessionStore | undefined

  constructor(ctx: Context, config: SessionServiceConfig = {}) {
    super(ctx, 'sessions')
    if (config.dir) this.store = new SessionStore(config.dir)
    ctx.effect(() => () => this.sessions.clear(), 'ctx.sessions')
  }

  /** Create and register a fresh session, or return the existing same-id one. */
  create(id = createId('session')): Session {
    const existing = this.sessions.get(id)
    if (existing) return existing
    const session = new Session(
      this.ctx,
      id,
      this.store ? event => this.store!.append(id, event) : undefined,
    )
    this.sessions.set(id, session)
    this.ctx.emit('session/created', session)
    return session
  }

  /**
   * Register a session, replaying any persisted log for `id`. Use this to
   * resume a prior conversation; unrelated new ids behave like {@link create}.
   */
  open(id: string): Session {
    const existing = this.sessions.get(id)
    if (existing) return existing
    const session = this.create(id)
    if (this.store) {
      const events = this.store.load(id)
      if (events.length > 0) session.restore(events)
    }
    return session
  }

  get(id: string): Session | undefined {
    return this.sessions.get(id)
  }

  list(): Session[] {
    return [...this.sessions.values()]
  }

  /** Session ids with a persisted log, when a store is configured. */
  persisted(): string[] {
    return this.store?.list() ?? []
  }

  /** Identifying metadata for persisted sessions, most recent first. */
  summaries(): SessionSummary[] {
    return this.store?.summaries() ?? []
  }

  /**
   * Remove a session from the registry and delete its persisted JSONL log.
   * Returns `true` when a live session or a stored log existed. Live agents
   * bound to the session are not disposed here; callers that own agents should
   * call `ctx.agents.delete(id)` first.
   */
  delete(id: string): boolean {
    const live = this.sessions.delete(id)
    const stored = this.store?.has(id) ?? false
    if (stored) this.store!.delete(id)
    return live || stored
  }
}

/** Configuration for {@link SessionService}. */
export interface SessionServiceConfig {
  /** Directory for JSONL session logs; omitted keeps sessions in memory. */
  dir?: string
}

export default SessionService
