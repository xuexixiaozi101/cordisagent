/**
 * JSONL session persistence. One directory holds one `<id>.jsonl` file per
 * session; each line is one durable {@link SessionEvent}. Writes are
 * synchronous append-only so a crash keeps every committed prefix.
 *
 * @module @cordisjs/plugin-agent/persistence
 */

import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { SessionEvent } from './session.ts'

/** Identifying metadata for one persisted session. */
export interface SessionSummary {
  id: string
  /** Timestamp of the first stored event. */
  createdAt: number
  /** Timestamp of the latest stored event (last conversation activity). */
  updatedAt: number
  /** Number of opened turns. */
  turns: number
  /** Number of model-visible user/assistant/tool messages. */
  messages: number
  /** User-facing session name, when explicitly set. */
  name?: string
  /** Session name or first user message text, the best human-readable label. */
  title?: string
  /** Latest user/assistant text. */
  preview?: string
}

function messageText(message: unknown): string {
  const content = (message as { content?: unknown } | undefined)?.content
  if (!Array.isArray(content)) return ''
  return content
    .filter((block): block is { type: 'text'; text: string } => (block as { type?: string })?.type === 'text')
    .map(block => block.text)
    .join('')
    .trim()
}

/**
 * Project the active branch of a raw persisted log. Legacy logs may lack
 * ids/parents, so apply the same migration {@link Session.restore} uses.
 */
function activeBranch(events: SessionEvent[]): SessionEvent[] {
  if (events.length === 0) return []
  const migrated = events.map((event, index) => ({
    ...event,
    id: event.id ?? `entry-${event.seq}`,
    parentId: event.parentId !== undefined
      ? event.parentId
      : index > 0
        ? events[index - 1]!.id ?? `entry-${events[index - 1]!.seq}`
        : null,
  }))
  const byId = new Map(migrated.map(event => [event.id, event]))
  const path: SessionEvent[] = []
  const seen = new Set<string>()
  let current: SessionEvent | undefined = migrated.at(-1)
  while (current && !seen.has(current.id)) {
    path.push(current)
    seen.add(current.id)
    current = current.parentId ? byId.get(current.parentId) : undefined
  }
  return path.reverse()
}

/**
 * Fold a persisted log into identifying metadata. Counts describe the active
 * branch (the transcript `/resume` restores), not every historical branch.
 */
export function summarizeSession(id: string, events: SessionEvent[]): SessionSummary {
  const branch = activeBranch(events)
  let name: string | undefined
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index]
    if (event.type !== 'session_info') continue
    name = String(event.data?.name ?? '').trim() || undefined
    break
  }
  let turns = 0
  let messages = 0
  let title: string | undefined
  let preview: string | undefined
  for (const event of branch) {
    switch (event.type) {
      case 'turn/start':
        turns += 1
        break
      case 'user/message': {
        messages += 1
        const text = messageText(event.data?.message)
        if (text) {
          title ??= text
          preview = text
        }
        break
      }
      case 'assistant/message': {
        messages += 1
        const text = messageText(event.data?.message)
        if (text) preview = text
        break
      }
      case 'tool/result':
        messages += 1
        break
    }
  }
  if (name) title = name
  return {
    id,
    createdAt: branch[0]?.time ?? events[0]?.time ?? 0,
    updatedAt: events.at(-1)?.time ?? 0,
    turns,
    messages,
    ...name === undefined ? {} : { name },
    ...title === undefined ? {} : { title },
    ...preview === undefined ? {} : { preview },
  }
}

export class SessionStore {
  readonly dir: string

  constructor(dir: string) {
    this.dir = resolve(dir)
    mkdirSync(this.dir, { recursive: true })
  }

  private path(id: string): string {
    return join(this.dir, `${id.replace(/[^a-zA-Z0-9._-]/g, '_')}.jsonl`)
  }

  /** Append one committed event as a single JSON line. */
  append(id: string, event: SessionEvent): void {
    appendFileSync(this.path(id), `${JSON.stringify(event)}\n`)
  }

  /** Read every valid event for one session, in order. */
  load(id: string): SessionEvent[] {
    const path = this.path(id)
    if (!existsSync(path)) return []
    const events: SessionEvent[] = []
    for (const line of readFileSync(path, 'utf8').split('\n')) {
      if (!line.trim()) continue
      try {
        events.push(JSON.parse(line) as SessionEvent)
      } catch {
        // A torn trailing line is ignored; every earlier event stays valid.
      }
    }
    return events
  }

  /** Session ids with a stored log. */
  list(): string[] {
    return readdirSync(this.dir)
      .filter(name => name.endsWith('.jsonl'))
      .map(name => name.slice(0, -'.jsonl'.length))
  }

  /** Identifying metadata for every stored session, most recent first. */
  summaries(): SessionSummary[] {
    return this.list()
      .map(id => summarizeSession(id, this.load(id)))
      .filter(summary => summary.updatedAt > 0)
      .sort((a, b) => b.updatedAt - a.updatedAt)
  }

  has(id: string): boolean {
    return existsSync(this.path(id))
  }

  delete(id: string): void {
    rmSync(this.path(id), { force: true })
  }
}
