/**
 * Line editor with CJK-aware wrapping, word movement, kill shortcuts and
 * shell-like history. Rendering returns display lines plus the cursor cell so
 * the terminal driver can place the caret precisely.
 *
 * @module examples/ui/editor
 */

import { charWidth, visibleWidth } from './ansi.ts'

const WORD = /[\w\u4e00-\u9fff]/

export interface EditorRender {
  lines: string[]
  /** Zero-based row/column inside the input area. */
  cursor: { row: number; col: number }
  /** Whether content above the visible window was clipped. */
  clippedTop: boolean
}

interface Chunk {
  start: number
  end: number
  text: string
}

export class Editor {
  text = ''
  /** Cursor offset in code units. */
  cursor = 0
  history: string[] = []
  private historyIndex = -1
  private draft = ''

  get empty(): boolean {
    return this.text.length === 0
  }

  setValue(value: string, cursor = value.length): void {
    this.text = value
    this.cursor = Math.max(0, Math.min(value.length, cursor))
  }

  clear(): void {
    this.text = ''
    this.cursor = 0
  }

  /** Consume the buffer: push it to history, clear it, and return the text. */
  consume(): string {
    const text = this.text
    if (text.trim()) this.pushHistory(text)
    this.clear()
    return text
  }

  /** Alias used by callers that model the buffer as a text field. */
  get value(): string {
    return this.text
  }

  set value(value: string) {
    this.text = value
  }

  insert(text: string): void {
    const clean = text.replace(/\r\n?/g, '\n')
    this.text = this.text.slice(0, this.cursor) + clean + this.text.slice(this.cursor)
    this.cursor += clean.length
  }

  backspace(): void {
    if (this.cursor === 0) return
    const previous = this.previousBoundary(this.cursor)
    this.text = this.text.slice(0, previous) + this.text.slice(this.cursor)
    this.cursor = previous
  }

  delete(): void {
    if (this.cursor >= this.text.length) return
    const next = this.nextBoundary(this.cursor)
    this.text = this.text.slice(0, this.cursor) + this.text.slice(next)
  }

  left(): void {
    this.cursor = this.previousBoundary(this.cursor)
  }

  right(): void {
    this.cursor = this.nextBoundary(this.cursor)
  }

  moveLeft(): void {
    this.left()
  }

  moveRight(): void {
    this.right()
  }

  wordLeft(): void {
    let index = this.cursor
    while (index > 0 && !WORD.test(this.text[index - 1]!)) index--
    while (index > 0 && WORD.test(this.text[index - 1]!)) index--
    this.cursor = index
  }

  wordRight(): void {
    let index = this.cursor
    while (index < this.text.length && !WORD.test(this.text[index]!)) index++
    while (index < this.text.length && WORD.test(this.text[index]!)) index++
    this.cursor = index
  }

  home(): void {
    const lineStart = this.text.lastIndexOf('\n', this.cursor - 1) + 1
    this.cursor = lineStart
  }

  end(): void {
    const lineEnd = this.text.indexOf('\n', this.cursor)
    this.cursor = lineEnd === -1 ? this.text.length : lineEnd
  }

  killToStart(): void {
    const lineStart = this.text.lastIndexOf('\n', this.cursor - 1) + 1
    this.text = this.text.slice(0, lineStart) + this.text.slice(this.cursor)
    this.cursor = lineStart
  }

  killToEnd(): void {
    const lineEnd = this.text.indexOf('\n', this.cursor)
    this.text = this.text.slice(0, this.cursor) + (lineEnd === -1 ? '' : this.text.slice(lineEnd))
  }

  deleteWord(): void {
    let index = this.cursor
    while (index > 0 && !WORD.test(this.text[index - 1]!)) index--
    while (index > 0 && WORD.test(this.text[index - 1]!)) index--
    this.text = this.text.slice(0, index) + this.text.slice(this.cursor)
    this.cursor = index
  }

  /** Insert a newline (Alt+Enter / Ctrl+J). */
  newline(): void {
    this.insert('\n')
  }

  /** Reset history navigation after the user edits the buffer. */
  resetHistory(): void {
    this.historyIndex = -1
    this.draft = ''
  }

  pushHistory(text: string): void {
    const trimmed = text.trim()
    if (trimmed && this.history.at(-1) !== trimmed) this.history.push(trimmed)
    this.historyIndex = -1
    this.draft = ''
  }

  historyPrev(): boolean {
    if (this.history.length === 0) return false
    if (this.historyIndex === -1) {
      this.draft = this.text
      this.historyIndex = this.history.length - 1
    } else if (this.historyIndex > 0) {
      this.historyIndex -= 1
    } else {
      return false
    }
    this.setValue(this.history[this.historyIndex]!)
    return true
  }

  historyNext(): boolean {
    if (this.historyIndex === -1) return false
    this.historyIndex += 1
    if (this.historyIndex >= this.history.length) {
      this.historyIndex = -1
      this.setValue(this.draft)
      return true
    }
    this.setValue(this.history[this.historyIndex]!)
    return true
  }

  /** Cursor position as row/column within the whole logical text. */
  cursorCell(width: number): { row: number; col: number } {
    const chunks = this.chunks(Math.max(1, width))
    for (let index = 0; index < chunks.length; index++) {
      const chunk = chunks[index]!
      if (this.cursor >= chunk.start && this.cursor < chunk.end) {
        return { row: index, col: visibleWidth(this.text.slice(chunk.start, this.cursor)) }
      }
      if (this.cursor === chunk.end) {
        const next = chunks[index + 1]
        // A soft wrap at exactly the width puts the caret on the next row.
        if (next && visibleWidth(chunk.text) >= width) return { row: index + 1, col: 0 }
        return { row: index, col: visibleWidth(chunk.text) }
      }
    }
    return { row: Math.max(0, chunks.length - 1), col: visibleWidth(chunks.at(-1)?.text ?? '') }
  }

  /** Layout all wrapped rows (no vertical clipping). */
  layout(width: number): { lines: string[]; cursor: { row: number; col: number } } {
    const limit = Math.max(1, width)
    return {
      lines: this.chunks(limit).map(chunk => chunk.text),
      cursor: this.cursorCell(limit),
    }
  }

  /**
   * Render the buffer wrapped to `width`. When the caret would fall outside
   * `maxRows`, the window scrolls so the caret is visible.
   */
  render(width: number, maxRows = 6): EditorRender {
    const limit = Math.max(1, width)
    const chunks = this.chunks(limit)
    const caret = this.cursorCell(limit)
    let offset = 0
    if (caret.row >= maxRows) offset = caret.row - maxRows + 1
    const visible = chunks.slice(offset, offset + maxRows)
    return {
      lines: visible.map(chunk => chunk.text),
      cursor: { row: caret.row - offset, col: caret.col },
      clippedTop: offset > 0,
    }
  }

  /** Split the buffer into display rows, remembering source offsets. */
  private chunks(width: number): Chunk[] {
    const chunks: Chunk[] = []
    let lineStart = 0
    const lines = this.text.split('\n')
    for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
      const line = lines[lineIndex]!
      if (line === '') {
        chunks.push({ start: lineStart, end: lineStart, text: '' })
      } else {
        let text = ''
        let textWidth = 0
        let chunkStart = lineStart
        let offset = 0
        for (const char of line) {
          const charW = charWidth(char)
          if (textWidth + charW > width && textWidth > 0) {
            chunks.push({ start: chunkStart, end: chunkStart + offset, text })
            text = ''
            textWidth = 0
            chunkStart = lineStart + offset
          }
          text += char
          textWidth += charW
          offset += char.length
        }
        chunks.push({ start: chunkStart, end: lineStart + line.length, text })
      }
      lineStart += line.length + 1
    }
    return chunks
  }

  private previousBoundary(index: number): number {
    if (index <= 0) return 0
    const code = this.text.charCodeAt(index - 1)
    if (code >= 0xdc00 && code <= 0xdfff && index >= 2) {
      const high = this.text.charCodeAt(index - 2)
      if (high >= 0xd800 && high <= 0xdbff) return index - 2
    }
    return index - 1
  }

  private nextBoundary(index: number): number {
    if (index >= this.text.length) return this.text.length
    const code = this.text.charCodeAt(index)
    if (code >= 0xd800 && code <= 0xdbff && index + 1 < this.text.length) {
      const low = this.text.charCodeAt(index + 1)
      if (low >= 0xdc00 && low <= 0xdfff) return index + 2
    }
    return index + 1
  }
}
