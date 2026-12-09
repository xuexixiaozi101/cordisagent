/**
 * Export the active branch of a session without touching the raw log.
 * Markdown is for sharing/reading; JSONL is the append-only event stream.
 *
 * @module @cordisjs/plugin-agent/session-export
 */

import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, extname, resolve } from 'node:path'
import type { Session, SessionEvent } from './session.ts'
import type { Message } from './types.ts'

export type SessionExportFormat = 'markdown' | 'jsonl'

/** Serialise the active branch as one JSON object per line. */
export function exportSessionJsonl(session: Session, fromId?: string | null): string {
  return session.getBranch(fromId).map(event => JSON.stringify(event)).join('\n') + '\n'
}

/** Render the active branch as a readable Markdown transcript. */
export function exportSessionMarkdown(session: Session, fromId?: string | null): string {
  const branch = session.getBranch(fromId)
  const name = session.name()
  const messages = branch.filter(event =>
    event.type === 'user/message' || event.type === 'assistant/message' || event.type === 'tool/result',
  )
  const lines: string[] = [
    `# ${name || `Session ${session.id}`}`,
    '',
    `- id: \`${session.id}\``,
    `- messages: ${messages.length}`,
    `- events: ${branch.length}`,
    `- exported: ${new Date().toISOString()}`,
  ]
  for (const event of branch) {
    const block = renderEvent(event)
    if (block) lines.push('', block)
  }
  return lines.join('\n') + '\n'
}

/** Write a Markdown or JSONL export, creating parent directories. */
export function writeSessionExport(
  session: Session,
  path: string,
  format: SessionExportFormat = extname(path).toLowerCase() === '.jsonl' ? 'jsonl' : 'markdown',
  fromId?: string | null,
): string {
  const target = resolve(path)
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(
    target,
    format === 'jsonl' ? exportSessionJsonl(session, fromId) : exportSessionMarkdown(session, fromId),
    'utf8',
  )
  return target
}

function renderEvent(event: SessionEvent): string | undefined {
  switch (event.type) {
    case 'user/message':
      return `## User\n\n${renderUserContent(event.data?.message)}`
    case 'assistant/message':
      return renderAssistant(event)
    case 'tool/result':
      return renderToolResult(event)
    case 'compaction':
      return `## Summary (compaction)\n\n${quote(String(event.data?.summary ?? ''))}`
    case 'branch_summary':
      return `## Summary (branch)\n\n${quote(String(event.data?.summary ?? ''))}`
    default:
      return undefined
  }
}

function renderAssistant(event: SessionEvent): string | undefined {
  const message = event.data?.message as Message | undefined
  if (!message) return undefined
  const parts: string[] = []
  const reasoning = message.content
    .filter(block => block.type === 'reasoning')
    .map(block => (block as { text: string }).text)
    .join('\n')
  if (reasoning.trim()) parts.push(`> 💭 ${reasoning.trim().split('\n').join('\n> ')}`)
  const text = textOf(message)
  if (text.trim()) parts.push(text.trim())
  for (const block of message.content) {
    if (block.type !== 'tool-call') continue
    parts.push(`### Tool call: ${block.name}\n\n${fence(block.arguments || '{}', 'json')}`)
  }
  return parts.length === 0 ? undefined : `## Assistant\n\n${parts.join('\n\n')}`
}

function renderToolResult(event: SessionEvent): string | undefined {
  const message = event.data?.message as Message | undefined
  if (!message) return undefined
  const result = message.content.find(block => block.type === 'tool-result') as
    | { name?: string; content?: string; images?: { mimeType: string }[]; isError?: boolean }
    | undefined
  if (!result) return undefined
  const title = `### Tool result: ${result.name ?? 'tool'}${result.isError ? ' (error)' : ''}`
  const body = fence(result.content ?? '', 'text')
  if (!result.images || result.images.length === 0) return `${title}\n\n${body}`
  const imageNote = result.images.map(image => `[image: ${image.mimeType}]`).join(', ')
  return `${title}\n\n${body}\n\n_Attached: ${imageNote}_`
}

function renderUserContent(message: Message | undefined): string {
  if (!message) return ''
  const parts: string[] = []
  for (const block of message.content) {
    if (block.type === 'text' && block.text.trim()) {
      parts.push(block.text.trim())
    } else if (block.type === 'image') {
      parts.push(block.url && !block.url.startsWith('data:') ? `![image](${block.url})` : `[image: ${block.mimeType}]`)
    }
  }
  return parts.join('\n\n')
}

function textOf(message: Message | undefined): string {
  if (!message) return ''
  return message.content
    .filter(block => block.type === 'text')
    .map(block => (block as { text: string }).text)
    .join('')
    .trim()
}

function quote(text: string): string {
  return text.trim().split('\n').map(line => `> ${line}`).join('\n')
}

function fence(text: string, language: string): string {
  const marker = text.includes('```') ? '~~~~' : '```'
  return `${marker}${language}\n${text}\n${marker}`
}
