/**
 * Session projection and transcript rendering.
 *
 * The UI never renders raw JSONL: it folds a branch (or a linear event log)
 * into display entries (user / assistant / reasoning / tool / summary), then
 * renders those entries as width-aware ANSI lines. The same projection feeds
 * the chat transcript, the `/resume` preview and the non-TTY fallback, so a
 * resumed session always shows the same history the model would see.
 *
 * @module examples/ui/session-view
 */

import {
  BRANCH_SUMMARY_PREFIX,
  BRANCH_SUMMARY_SUFFIX,
  COMPACTION_SUMMARY_PREFIX,
  COMPACTION_SUMMARY_SUFFIX,
  type Message,
  type Session,
  type SessionEvent,
  type TokenUsage,
} from '../../src/index.ts'
import {
  bold,
  clip,
  cyan,
  dim,
  formatAgo,
  formatTokens,
  gray,
  green,
  magenta,
  oneLine,
  red,
  stripAnsi,
  truncateAnsi,
  visibleWidth,
  wrapText,
  yellow,
} from './ansi.ts'
import { renderMarkdown } from './markdown.ts'

export type Tone = 'normal' | 'dim' | 'accent' | 'warn' | 'error' | 'success'

export type Entry =
  | { kind: 'user'; text: string; at?: number }
  | { kind: 'assistant'; text: string; at?: number }
  | { kind: 'reasoning'; text: string; streaming?: boolean }
  | {
    kind: 'tool'
    id?: string
    name: string
    args: string
    content: string
    isError?: boolean
    elapsedMs?: number
  }
  | { kind: 'summary'; label: string; text: string; tone: 'dim' | 'accent' }
  | { kind: 'info'; text: string; tone: Tone }
  | { kind: 'error'; text: string }

/** Prefix the team router puts on messages delivered to the lead. */
const TEAMMATE_PREFIX = '[teammate '

function tidy(text: string): string {
  return text.replace(/\n{3,}/g, '\n\n').trimEnd()
}

function textOf(message: Message | undefined): string {
  if (!message) return ''
  return message.content
    .filter(block => block.type === 'text')
    .map(block => (block as { text: string }).text)
    .join('')
}

function summaryOf(text: string): { label: string; body: string; tone: 'dim' | 'accent' } | undefined {
  const cases: [string, string, string, 'dim' | 'accent'][] = [
    [COMPACTION_SUMMARY_PREFIX, COMPACTION_SUMMARY_SUFFIX, 'compaction', 'dim'],
    [BRANCH_SUMMARY_PREFIX, BRANCH_SUMMARY_SUFFIX, 'branch summary', 'accent'],
  ]
  for (const [prefix, suffix, label, tone] of cases) {
    if (!text.startsWith(prefix)) continue
    let body = text.slice(prefix.length)
    if (body.endsWith(suffix)) body = body.slice(0, -suffix.length)
    return { label, body: body.trim(), tone }
  }
  return undefined
}

/**
 * Fold an ordered event list into display entries. The input is usually the
 * active branch; passing the whole log renders a linear session.
 */
export function transcriptFromEvents(events: readonly SessionEvent[]): Entry[] {
  const entries: Entry[] = []
  const calls = new Map<string, { name: string; args: string; at: number }>()
  for (const event of events) {
    switch (event.type) {
      case 'user/message': {
        const message = event.data?.message as Message | undefined
        const text = textOf(message)
        if (text.startsWith(TEAMMATE_PREFIX)) {
          const from = text.match(/^\[teammate ([^\s\]]+)/)?.[1] ?? 'teammate'
          entries.push({
            kind: 'info',
            text: `⚑ ${from}: ${text.replace(/^\[teammate[^\]]*\]\n?/, '')}`,
            tone: 'accent',
          })
          break
        }
        const summary = summaryOf(text)
        if (summary) {
          entries.push({ kind: 'summary', label: summary.label, text: summary.body, tone: summary.tone })
        } else {
          entries.push({ kind: 'user', text, at: event.time })
        }
        break
      }
      case 'assistant/message': {
        const message = event.data?.message as Message | undefined
        if (!message) break
        for (const block of message.content) {
          if (block.type === 'tool-call') {
            calls.set(block.id, { name: block.name, args: block.arguments, at: event.time })
          }
        }
        const reasoning = message.content
          .filter(block => block.type === 'reasoning')
          .map(block => (block as { text: string }).text)
          .join('')
        if (reasoning.trim()) entries.push({ kind: 'reasoning', text: tidy(reasoning) })
        const text = tidy(textOf(message))
        if (text.trim()) entries.push({ kind: 'assistant', text, at: event.time })
        break
      }
      case 'tool/result': {
        const message = event.data?.message as Message | undefined
        if (!message) break
        for (const block of message.content) {
          if (block.type !== 'tool-result') continue
          const call = calls.get(block.id)
          entries.push({
            kind: 'tool',
            id: block.id,
            name: block.name,
            args: call?.args ?? '',
            content: block.content,
            ...block.isError ? { isError: true } : {},
            ...call ? { elapsedMs: event.time - call.at } : {},
          })
        }
        break
      }
      case 'branch_summary':
        entries.push({
          kind: 'summary',
          label: 'branch summary',
          text: String(event.data?.summary ?? '').trim(),
          tone: 'accent',
        })
        break
      case 'compaction':
        entries.push({
          kind: 'summary',
          label: 'compaction',
          text: String(event.data?.summary ?? '').trim(),
          tone: 'dim',
        })
        break
      default:
        break
    }
  }
  return entries
}

/** Project the active branch (or another branch tip) into display entries. */
export function buildTranscript(session: Session, fromId?: string | null): Entry[] {
  return transcriptFromEvents(session.getBranch(fromId))
}

/** Alias used by tests and external previews. */
export const transcriptFromSession = buildTranscript

// --- transcript rendering ---------------------------------------------------

export interface RenderOptions {
  /** Maximum tool output lines before folding. */
  toolLines?: number
  /** Width available for content. */
  width: number
}

function roleHeader(label: string, color: (text: string) => string): string {
  return `${color('▌')} ${bold(color(label))}`
}

/** Render one transcript entry to ANSI lines. */
export function renderEntry(entry: Entry, options: RenderOptions): string[] {
  const width = Math.max(10, options.width)
  const lines: string[] = []
  switch (entry.kind) {
    case 'user': {
      lines.push(roleHeader('you', cyan))
      for (const line of wrapText(entry.text || '(empty)', width - 2)) {
        lines.push(`${cyan('▌')} ${line}`)
      }
      break
    }
    case 'assistant': {
      lines.push(roleHeader('assistant', magenta))
      for (const line of renderMarkdown(entry.text, width - 2)) lines.push(`  ${line}`)
      break
    }
    case 'reasoning': {
      lines.push(`${dim('💭 reasoning')}${entry.streaming ? dim(' …') : ''}`)
      for (const line of wrapText(entry.text, width - 3)) lines.push(dim(`  ${line}`))
      break
    }
    case 'tool': {
      const status = entry.isError ? red('failed') : green('ok')
      const elapsed = entry.elapsedMs === undefined ? '' : ` · ${formatDuration(entry.elapsedMs)}`
      lines.push(`${cyan('⚙')} ${bold(cyan(entry.name))} ${status}${dim(elapsed)}`)
      const args = formatToolArgs(entry.args, width - 4)
      if (args) {
        for (const line of wrapText(args, width - 4).slice(0, 3)) lines.push(dim(`  ${line}`))
      }
      const content = entry.content.replace(/\n+$/, '')
      const contentLines = content ? content.split('\n') : ['(no output)']
      const limit = options.toolLines ?? 12
      const shown = contentLines.slice(0, limit)
      for (const line of shown) {
        lines.push(`${entry.isError ? red('  │') : dim('  │')} ${entry.isError ? red(clip(line, width - 4)) : dim(clip(line, width - 4))}`)
      }
      if (contentLines.length > shown.length) {
        lines.push(dim(`  │ … ${contentLines.length - shown.length} more lines`))
      }
      break
    }
    case 'summary': {
      const color = entry.tone === 'accent' ? magenta : dim
      const header = `── ${entry.label} `
      lines.push(color(header + '─'.repeat(Math.max(0, width - visibleWidth(header) - 1))))
      for (const line of wrapText(entry.text, width - 2)) lines.push(color(`│ ${line}`))
      lines.push(color('──'))
      break
    }
    case 'info': {
      const color = toneColor(entry.tone)
      for (const line of wrapText(entry.text, width)) lines.push(color(line))
      break
    }
    case 'error': {
      for (const line of wrapText(entry.text, width)) lines.push(red(line))
      break
    }
  }
  return lines
}

/**
 * Render a whole transcript with a blank line between entries. Accepts either
 * a legacy numeric `toolLines` argument or an options object.
 */
export function renderTranscript(
  entries: readonly Entry[],
  width: number,
  toolLines: number | { toolLines?: number } = 12,
): string[] {
  const limit = typeof toolLines === 'number' ? toolLines : toolLines.toolLines ?? 12
  const lines: string[] = []
  for (const entry of entries) {
    if (lines.length > 0) lines.push('')
    lines.push(...renderEntry(entry, { width, toolLines: limit }))
  }
  return lines.map(line => truncateAnsi(line, width))
}

function toneColor(tone: Tone): (text: string) => string {
  switch (tone) {
    case 'dim': return dim
    case 'accent': return magenta
    case 'warn': return yellow
    case 'error': return red
    case 'success': return green
    default: return (text: string) => text
  }
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`
  return `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)}s`
}

/** Format raw tool-call JSON on one line, e.g. `command="ls" cwd="/tmp"`. */
export function formatToolArgs(raw: string, width = Infinity): string {
  if (!raw) return ''
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>
    return Object.entries(parsed)
      .map(([key, value]) => {
        if (typeof value === 'string') return `${key}=${JSON.stringify(width === Infinity ? value : clip(value, width))}`
        return `${key}=${JSON.stringify(value)}`
      })
      .join(' ')
  } catch {
    return width === Infinity ? oneLine(raw) : oneLine(raw, width)
  }
}

/** Backwards-compatible alias. */
export const prettyArgs = formatToolArgs

// --- session preview --------------------------------------------------------

export interface SessionPreview {
  id?: string
  title: string
  firstUser?: string
  updatedAt: number
  /** Number of model-visible messages on the branch. */
  messages: number
  turns: number
  /** Total model-visible messages (same as `messages`; kept for previews). */
  total: number
  entries: Entry[]
}

/** Build a preview from a linear event log (all branch tips included). */
export function previewFromEvents(events: readonly SessionEvent[]): SessionPreview {
  const entries = transcriptFromEvents(events)
  const users = events.filter(event => event.type === 'user/message')
  const first = users
    .map(event => textOf(event.data?.message as Message | undefined))
    .find(text => text.trim() && !text.startsWith(TEAMMATE_PREFIX))
  const messages = events.filter(event =>
    event.type === 'user/message' || event.type === 'assistant/message' || event.type === 'tool/result',
  ).length
  const turns = events.filter(event => event.type === 'turn/start').length
  return {
    title: first ? oneLine(first, 100) : '(empty session)',
    ...first ? { firstUser: oneLine(first, 160) } : {},
    updatedAt: events.at(-1)?.time ?? 0,
    messages,
    turns,
    total: messages,
    entries,
  }
}

/** Build a rich preview for the resume picker from a session's active branch. */
export function buildSessionPreview(session: Session): SessionPreview {
  return { ...previewFromEvents(session.getBranch()), id: session.id }
}

/** Render a compact preview (first user message + latest turns) for a picker. */
export function renderPreview(preview: SessionPreview, width: number, height: number): string[] {
  const lines: string[] = []
  const stats = `${preview.messages} messages · ${preview.turns} turns · ${formatAgo(preview.updatedAt)}`
  lines.push(dim(stats))
  if (preview.firstUser) {
    lines.push('')
    lines.push(dim('first message'))
    for (const line of wrapText(preview.firstUser, Math.max(1, width - 2)).slice(0, 2)) lines.push(cyan(line))
  }
  const tail = preview.entries.filter(entry => entry.kind === 'user' || entry.kind === 'assistant').slice(-6)
  if (tail.length > 0) {
    lines.push('')
    lines.push(dim('最近对话'))
    for (const entry of tail) {
      const label = entry.kind === 'user' ? cyan('you') : magenta('assistant')
      const text = entry.kind === 'user' || entry.kind === 'assistant' ? entry.text : ''
      const wrapped = wrapText(oneLine(text), Math.max(1, width - 2))
      lines.push(`${label} ${dim('·')} ${wrapped[0] ?? ''}`)
      for (const line of wrapped.slice(1, 2)) lines.push(`  ${line}`)
    }
  }
  return lines
    .slice(0, Math.max(0, height))
    .map(line => truncateAnsi(line, width))
}

// --- branch tree rows -------------------------------------------------------

/** One cursor-selectable row in the session tree picker. */
export interface TreeRow {
  id: string | null
  label: string
  detail: string
  connector: string
  active: boolean
  leaf: boolean
  editable: boolean
  kind: string
}

const VISIBLE = new Set(['user/message', 'assistant/message', 'tool/result', 'branch_summary', 'compaction'])

interface VNode {
  event: SessionEvent
  children: VNode[]
}

function eventPreview(event: SessionEvent): string {
  switch (event.type) {
    case 'user/message':
      return `👤 ${oneLine(textOf(event.data?.message as Message)) || '(empty)'}`
    case 'assistant/message': {
      const message = event.data?.message as Message
      const text = oneLine(textOf(message))
      if (text) return `🤖 ${text}`
      const calls = message.content.filter(block => block.type === 'tool-call').map(block => block.name)
      return calls.length > 0 ? `🤖 tools: ${calls.join(', ')}` : '🤖 (empty)'
    }
    case 'tool/result': {
      const message = event.data?.message as Message
      const result = message.content.find(block => block.type === 'tool-result') as
        | { name?: string; content?: string }
        | undefined
      return `⚙ ${result?.name ?? 'tool'}: ${oneLine((result?.content ?? '').split('\n')[0] ?? '')}`
    }
    case 'branch_summary':
      return '⑂ branch summary'
    case 'compaction':
      return '⧉ compaction'
    default:
      return event.type
  }
}

function formatTime(timestamp: number): string {
  const date = new Date(timestamp)
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/**
 * Flatten the session tree into rows with connectors. Structural events are
 * lifted into their nearest visible ancestor; single-child chains stay flat.
 */
export function buildTreeRows(session: Session): TreeRow[] {
  const path = session.getBranch()
  const labels = session.labels()
  const active = new Set(path.map(event => event.id))
  let visibleLeafId: string | null = null
  for (let index = path.length - 1; index >= 0; index--) {
    if (VISIBLE.has(path[index]!.type)) {
      visibleLeafId = path[index]!.id
      break
    }
  }

  const visibleChildren = (nodes: ReturnType<Session['getTree']>): VNode[] => {
    const result: VNode[] = []
    for (const node of nodes) {
      if (VISIBLE.has(node.event.type)) {
        result.push({ event: node.event, children: visibleChildren(node.children) })
      } else {
        result.push(...visibleChildren(node.children))
      }
    }
    return result
  }
  const sortActiveFirst = (nodes: VNode[]): void => {
    nodes.sort((a, b) => {
      const rankA = active.has(a.event.id) ? 0 : 1
      const rankB = active.has(b.event.id) ? 0 : 1
      return rankA - rankB || a.event.seq - b.event.seq
    })
    for (const node of nodes) sortActiveFirst(node.children)
  }

  const roots = visibleChildren(session.getTree())
  sortActiveFirst(roots)

  const rows: TreeRow[] = []
  const walk = (node: VNode, prefix: string, isLast: boolean, continuation: boolean, isRoot: boolean): void => {
    const connector = isRoot || continuation ? '' : isLast ? '└─ ' : '├─ '
    const preview = eventPreview(node.event)
    rows.push({
      id: node.event.id,
      label: labels.has(node.event.id) ? `🏷 ${labels.get(node.event.id)} · ${preview}` : preview,
      detail: formatTime(node.event.time),
      connector: prefix + connector,
      active: active.has(node.event.id),
      leaf: node.event.id === visibleLeafId,
      editable: node.event.type === 'user/message',
      kind: node.event.type,
    })
    const childBase = prefix + (isRoot || continuation ? '' : isLast ? '   ' : '│  ')
    const children = node.children
    if (children.length === 1) {
      walk(children[0]!, childBase, true, true, false)
    } else {
      children.forEach((child, index) => walk(child, childBase, index === children.length - 1, false, false))
    }
  }
  roots.forEach((root, index) => walk(root, '', index === roots.length - 1, false, true))
  rows.unshift({
    id: null,
    label: '↺ start of conversation',
    detail: 'root',
    connector: '',
    active: false,
    leaf: visibleLeafId === null,
    editable: false,
    kind: 'root',
  })
  return rows
}

// --- stats ------------------------------------------------------------------

export interface SessionStats {
  events: number
  branchEvents: number
  messages: number
  userMessages: number
  turns: number
  usage?: TokenUsage
}

export function sessionStats(session: Session): SessionStats {
  const branch = session.getBranch()
  return {
    events: session.events.length,
    branchEvents: branch.length,
    messages: branch.filter(event =>
      event.type === 'user/message' || event.type === 'assistant/message' || event.type === 'tool/result',
    ).length,
    userMessages: branch.filter(event => event.type === 'user/message').length,
    turns: branch.filter(event => event.type === 'turn/start').length,
    usage: session.lastUsage(),
  }
}

/** One-line usage summary, e.g. `in 12.3k · out 4.1k`. */
export function formatUsage(usage: TokenUsage | undefined): string | undefined {
  if (!usage) return undefined
  return `in ${formatTokens(usage.inputTokens)} · out ${formatTokens(usage.outputTokens)}`
}

/** Plain-text transcript used by the non-TTY fallback. */
export function renderPlainTranscript(entries: Entry[], width = 100): string[] {
  return renderTranscript(entries, width, 8).map(line => stripAnsi(line))
}

export { gray, yellow }
