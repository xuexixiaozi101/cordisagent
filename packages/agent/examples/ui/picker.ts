/**
 * Modal pickers: resume a persisted session with a rich preview, or navigate
 * the session tree to continue / edit / summarize a branch.
 *
 * @module examples/ui/picker
 */

import type { Context } from 'cordis'
import type { SessionSummary } from '../../src/index.ts'
import type { Key } from './terminal.ts'
import {
  bold,
  clip,
  cyan,
  dim,
  formatAgo,
  gray,
  inverse,
  magenta,
  padRight,
  red,
  truncateAnsi,
  visibleWidth,
  yellow,
} from './ansi.ts'
import { fuzzyFilter } from './fuzzy.ts'
import {
  buildSessionPreview,
  buildTreeRows,
  renderPreview,
  type SessionPreview,
  type TreeRow,
} from './session-view.ts'

export interface PickerRender {
  lines: string[]
  hint: string
}

function isPrintable(key: Key): boolean {
  if (key.ctrl || key.meta) return false
  if (!key.sequence) return false
  if (key.name === 'space') return true
  if (key.name && key.name.length > 1) return false
  return true
}

/** Result of one key press in the session picker. */
export type SessionPickerAction = 'resume' | 'cancel' | 'delete' | 'delete-current'

/** Modal session picker with search, two-pane preview and scrolling. */
export class SessionPicker {
  query = ''
  index = 0
  private all: SessionSummary[]
  private filtered: SessionSummary[]
  private readonly previews = new Map<string, SessionPreview>()
  /** Session awaiting delete confirmation. */
  private confirmingId?: string

  constructor(
    private readonly ctx: Context,
    private readonly currentId: string,
    summaries?: SessionSummary[],
  ) {
    this.all = [...summaries ?? ctx.sessions.summaries()]
    this.filtered = this.all
  }

  /** Total sessions in the picker (before the search filter). */
  get count(): number {
    return this.all.length
  }

  isEmpty(): boolean {
    return this.all.length === 0
  }

  /** Drop a deleted session from the cached list and preview cache. */
  forget(id: string): void {
    this.all = this.all.filter(summary => summary.id !== id)
    this.previews.delete(id)
    this.confirmingId = undefined
    this.refilter(false)
    // If the search only matched the deleted session, reset it so the
    // remaining sessions are visible instead of an empty list.
    if (this.filtered.length === 0) {
      this.query = ''
      this.refilter(false)
    }
    this.index = Math.max(0, Math.min(this.index, this.filtered.length - 1))
  }

  /** Re-filter the cached summary list after the query changes. */
  private refilter(reset = true): void {
    const query = this.query.trim()
    this.filtered = query
      ? fuzzyFilter(this.all, query, summary => [summary.name ?? '', summary.title ?? '', summary.preview ?? '', summary.id])
      : this.all
    if (reset) this.index = Math.max(0, Math.min(this.index, this.filtered.length - 1))
  }

  selected(): SessionSummary | undefined {
    return this.filtered[this.index]
  }

  handleKey(key: Key): SessionPickerAction | undefined {
    // A pending delete consumes the next key: y/Enter confirms, n/Esc cancels.
    if (this.confirmingId) {
      if (key.name === 'escape' || (key.ctrl && key.name === 'c')) {
        this.confirmingId = undefined
        return
      }
      if (key.name === 'return' || key.name === 'enter' || key.sequence === 'y' || key.sequence === 'Y') {
        this.confirmingId = undefined
        return 'delete'
      }
      if (key.sequence === 'n' || key.sequence === 'N') {
        this.confirmingId = undefined
      }
      return
    }
    if (key.name === 'escape' || (key.ctrl && key.name === 'c')) return 'cancel'
    if (key.name === 'return' || key.name === 'enter') {
      return this.filtered.length > 0 ? 'resume' : undefined
    }
    // Ctrl-D / Delete asks for confirmation; plain `d` stays available for search.
    if ((key.ctrl && key.name === 'd') || key.name === 'delete') {
      const selected = this.selected()
      if (!selected) return
      if (selected.id === this.currentId) return 'delete-current'
      this.confirmingId = selected.id
      return
    }
    if (key.name === 'up') {
      this.index = (this.index - 1 + this.filtered.length) % Math.max(1, this.filtered.length)
      return
    }
    if (key.name === 'down') {
      this.index = (this.index + 1) % Math.max(1, this.filtered.length)
      return
    }
    if (key.name === 'pageup') {
      this.index = Math.max(0, this.index - 8)
      return
    }
    if (key.name === 'pagedown') {
      this.index = Math.min(Math.max(0, this.filtered.length - 1), this.index + 8)
      return
    }
    if (key.name === 'home') {
      this.index = 0
      return
    }
    if (key.name === 'end') {
      this.index = Math.max(0, this.filtered.length - 1)
      return
    }
    if (key.ctrl && key.name === 'u') {
      this.query = ''
      this.refilter()
      return
    }
    if (key.name === 'backspace') {
      this.query = this.query.slice(0, -1)
      this.refilter()
      return
    }
    if (isPrintable(key)) {
      this.query += key.sequence
      this.refilter()
    }
    return undefined
  }

  private preview(summary: SessionSummary): SessionPreview {
    const cached = this.previews.get(summary.id)
    if (cached) return cached
    const session = this.ctx.sessions.open(summary.id)
    const preview = buildSessionPreview(session)
    this.previews.set(summary.id, preview)
    return preview
  }

  render(width: number, height: number): PickerRender {
    const lines: string[] = []
    const title = `${bold(cyan('Resume a session'))} ${dim(`${this.filtered.length}/${this.all.length}`)}`
    lines.push(title)
    const search = this.query
      ? `${cyan('search')} ${this.query}${bold('▏')}`
      : dim('type to search title, preview or id')
    lines.push(`${cyan('🔍')} ${search}`)
    lines.push('')
    const confirmId = this.confirmingId
    if (confirmId) {
      lines.push(
        `${yellow('⚠ 删除')} ${red(clip(confirmId, Math.max(8, width - 34)))}`
        + dim(' · 会删除 .jsonl 文件且不可恢复'),
      )
    }

    const listHeight = Math.max(1, height - (confirmId ? 5 : 4))
    const narrow = width < 100 || height < 14
    const listWidth = narrow ? width : Math.min(52, Math.floor(width * 0.46))
    const itemRows = Math.max(1, Math.floor(listHeight / 2))
    const start = Math.max(
      0,
      Math.min(this.index - Math.floor(itemRows / 2), Math.max(0, this.filtered.length - itemRows)),
    )
    const listLines: string[] = []
    for (let offset = 0; offset < itemRows; offset++) {
      const summary = this.filtered[start + offset]
      if (!summary) {
        listLines.push('')
        continue
      }
      const selected = start + offset === this.index
      const current = summary.id === this.currentId
      const marker = current ? cyan('◆') : dim('○')
      const titleText = clip(summary.name ?? summary.title ?? summary.preview ?? '(empty)', listWidth - 4)
      const meta = `${summary.id} · ${summary.messages} msg · ${summary.turns} turn${summary.turns === 1 ? '' : 's'} · ${formatAgo(summary.updatedAt)}`
      const first = `${marker} ${selected ? bold(titleText) : titleText}`
      listLines.push(selected ? inverse(padRight(truncateAnsi(first, listWidth), listWidth)) : padRight(first, listWidth))
      const second = `  ${dim(clip(meta, listWidth - 2))}`
      listLines.push(selected ? inverse(padRight(truncateAnsi(second, listWidth), listWidth)) : second)
    }

    if (narrow) {
      lines.push(...listLines)
      const selected = this.selected()
      if (selected && listHeight > itemRows) {
        const preview = this.preview(selected)
        lines.push('')
        lines.push(...renderPreview(preview, width, Math.max(0, height - 5 - itemRows)))
      }
    } else {
      const selected = this.selected()
      const previewLines = selected
        ? renderPreview(this.preview(selected), width - listWidth - 3, listHeight)
        : [dim('no session selected')]
      for (let row = 0; row < listHeight; row++) {
        const left = truncateAnsi(listLines[row] ?? '', listWidth)
        const right = previewLines[row] ?? ''
        lines.push(`${padRight(left, listWidth)} ${dim('│')} ${right}`)
      }
    }

    const hint = confirmId
      ? 'y / Enter 确认删除 · n / Esc 取消'
      : '↑/↓ 选择 · Enter 恢复 · Ctrl-D 删除 · 输入搜索 · Ctrl-U 清空 · Esc 取消'
    return { lines: lines.slice(0, height), hint }
  }
}

export type BranchAction = 'continue' | 'edit' | 'summary' | 'label' | 'cancel'

/** Tree picker over the append-only session log. */
export class BranchPicker {
  readonly rows: TreeRow[]
  index: number

  constructor(session: Parameters<typeof buildTreeRows>[0]) {
    this.rows = buildTreeRows(session)
    const leaf = this.rows.findIndex(row => row.leaf)
    this.index = leaf >= 0 ? leaf : Math.max(0, this.rows.length - 1)
  }

  selected(): TreeRow | undefined {
    return this.rows[this.index]
  }

  handleKey(key: Key): BranchAction | undefined {
    if (key.name === 'escape' || (key.ctrl && key.name === 'c')) return 'cancel'
    if (key.name === 'up') {
      this.index = (this.index - 1 + this.rows.length) % Math.max(1, this.rows.length)
      return
    }
    if (key.name === 'down') {
      this.index = (this.index + 1) % Math.max(1, this.rows.length)
      return
    }
    if (key.name === 'pageup') {
      this.index = Math.max(0, this.index - 10)
      return
    }
    if (key.name === 'pagedown') {
      this.index = Math.min(this.rows.length - 1, this.index + 10)
      return
    }
    if (key.name === 'home') {
      this.index = 0
      return
    }
    if (key.name === 'end') {
      this.index = this.rows.length - 1
      return
    }
    if (key.name === 'return' || key.name === 'enter') return 'continue'
    if (!key.ctrl && !key.meta && key.sequence === 's') return 'summary'
    if (!key.ctrl && !key.meta && key.sequence === 'e') return 'edit'
    if (!key.ctrl && !key.meta && key.sequence === 'l') return 'label'
    return undefined
  }

  render(width: number, height: number): PickerRender {
    const lines: string[] = [bold(cyan('Session tree')), '']
    const listHeight = Math.max(1, height - 3)
    const start = Math.max(
      0,
      Math.min(this.index - Math.floor(listHeight / 2), Math.max(0, this.rows.length - listHeight)),
    )
    for (let offset = 0; offset < listHeight; offset++) {
      const row = this.rows[start + offset]
      if (!row) {
        lines.push('')
        continue
      }
      const selected = start + offset === this.index
      const marker = row.leaf ? magenta('◆') : row.active ? cyan('●') : dim('○')
      const plain = `${row.connector}${marker} ${row.label}`
      const room = Math.max(6, width - visibleWidth(row.detail) - 2)
      const label = row.leaf ? magenta(clip(plain, room)) : row.active ? clip(plain, room) : dim(clip(plain, room))
      const line = `${padRight(label, width - visibleWidth(row.detail) - 1)}${dim(row.detail)}`
      lines.push(selected ? inverse(truncateAnsi(line, width)) : line)
    }
    const selected = this.selected()
    const marker = selected?.leaf
      ? magenta('◆ leaf')
      : selected?.active ? cyan('● active branch') : gray('○ other branch')
    lines.push(dim(`${marker}${selected?.editable ? dim(' · 可编辑用户消息') : ''}`))
    return {
      lines: lines.slice(0, height),
      hint: '↑/↓ 移动 · Enter 继续 · e 编辑 · s 分支+摘要 · l 标签 · Esc 取消',
    }
  }
}

/** Shared empty-state line for pickers. */
export function emptyPicker(width: number, message: string): string {
  return dim(clip(message, width))
}

export { yellow, red }
