/**
 * Full-screen terminal driver with differential (row-level) rendering.
 *
 * Only rows whose content changed are rewritten, wrapped in synchronized
 * output (`DEC 2026`) when the terminal supports it. This keeps streaming
 * markdown from flickering and avoids repainting the whole transcript on every
 * model delta.
 *
 * @module examples/ui/terminal
 */

import { emitKeypressEvents } from 'node:readline'
import { truncateAnsi } from './ansi.ts'

/** One parsed key event. */
export interface Key {
  sequence: string
  name?: string
  ctrl?: boolean
  meta?: boolean
  shift?: boolean
}

export interface CursorPosition {
  /** Zero-based row inside the rendered frame. */
  row: number
  /** Zero-based column. */
  col: number
}

/** Full-screen terminal with a diffing renderer. */
export class Terminal {
  private keyHandler?: (key: Key) => void
  private resizeHandler?: () => void
  private readonly dispatch = (_sequence: string, key: Key) => this.keyHandler?.(key)
  private readonly dispatchResize = () => {
    this.lastLines = []
    this.resizeHandler?.()
  }

  private lastLines: string[] = []
  private lastWidth = 0
  private entered = false

  constructor(
    private readonly input: NodeJS.ReadStream,
    private readonly output: NodeJS.WriteStream,
  ) {}

  get width(): number {
    return Math.max(20, this.output.columns ?? 80)
  }

  get rows(): number {
    return Math.max(6, this.output.rows ?? 24)
  }

  get isTTY(): boolean {
    return Boolean(this.input.isTTY && this.output.isTTY)
  }

  enter(): void {
    if (this.entered) return
    this.entered = true
    emitKeypressEvents(this.input)
    if (this.input.isTTY) this.input.setRawMode(true)
    this.input.resume()
    this.input.on('keypress', this.dispatch)
    this.output.on('resize', this.dispatchResize)
    // Alternate screen, hidden cursor, and bracketed paste markers. The paste
    // markers are left enabled so pasted newlines can be detected by the app.
    this.output.write('\x1b[?1049h\x1b[?25l\x1b[2J\x1b[H\x1b[?2004h')
    this.lastLines = []
  }

  leave(): void {
    if (!this.entered) return
    this.entered = false
    this.input.off('keypress', this.dispatch)
    this.output.off('resize', this.dispatchResize)
    this.output.write('\x1b[0m\x1b[?2004l\x1b[?25h\x1b[?1049l')
    if (this.input.isTTY) this.input.setRawMode(false)
    this.input.pause()
  }

  onKey(handler: (key: Key) => void): void {
    this.keyHandler = handler
  }

  onResize(handler: () => void): void {
    this.resizeHandler = handler
  }

  /** Force the next {@link render} to repaint every row. */
  invalidate(): void {
    this.lastLines = []
  }

  /** Paint `lines` (one per row) and place the cursor, or hide it. */
  render(lines: string[], cursor?: CursorPosition): void {
    const rows = this.rows
    const width = this.width
    if (width !== this.lastWidth) {
      this.lastWidth = width
      this.lastLines = []
    }

    let out = '\x1b[?2026h'
    for (let row = 0; row < rows; row++) {
      const line = truncateAnsi(lines[row] ?? '', width)
      if (this.lastLines[row] === line) continue
      this.lastLines[row] = line
      // Clear the row before writing so a full-width line never leaves the
      // erase going to the following row (pending-wrap state).
      out += `\x1b[${row + 1};1H\x1b[K${line}`
    }
    if (cursor) {
      const row = Math.max(1, Math.min(rows, cursor.row + 1))
      const col = Math.max(1, Math.min(width, cursor.col + 1))
      out += `\x1b[${row};${col}H\x1b[?25h`
    } else {
      out += '\x1b[?25l'
    }
    out += '\x1b[?2026l'
    this.output.write(out)
  }

  beep(): void {
    this.output.write('\x07')
  }
}
