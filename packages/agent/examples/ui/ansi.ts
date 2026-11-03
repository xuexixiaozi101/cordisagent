/**
 * ANSI helpers: color, width measurement, clipping and wrapping.
 *
 * Width measurement counts CJK/emoji as two columns, so the UI stays aligned
 * for Chinese prompts and tool output.
 *
 * @module examples/ui/ansi
 */

// eslint-disable-next-line no-control-regex
const ANSI_PATTERN = /\x1b\[[0-9;?]*[A-Za-z]/g

export const dim = (text: string) => `\x1b[2m${text}\x1b[0m`
export const bold = (text: string) => `\x1b[1m${text}\x1b[0m`
export const italic = (text: string) => `\x1b[3m${text}\x1b[0m`
export const underline = (text: string) => `\x1b[4m${text}\x1b[0m`
export const inverse = (text: string) => `\x1b[7m${text}\x1b[0m`
export const red = (text: string) => `\x1b[31m${text}\x1b[0m`
export const green = (text: string) => `\x1b[32m${text}\x1b[0m`
export const yellow = (text: string) => `\x1b[33m${text}\x1b[0m`
export const blue = (text: string) => `\x1b[34m${text}\x1b[0m`
export const magenta = (text: string) => `\x1b[35m${text}\x1b[0m`
export const cyan = (text: string) => `\x1b[36m${text}\x1b[0m`
export const white = (text: string) => `\x1b[37m${text}\x1b[0m`
export const gray = (text: string) => `\x1b[90m${text}\x1b[0m`

/** Wrap text in a truecolor escape; falls back to 256-color values. */
export function rgb(r: number, g: number, b: number, text: string): string {
  return `\x1b[38;2;${r};${g};${b}m${text}\x1b[0m`
}

/** Remove ANSI escape sequences. */
export function stripAnsi(text: string): string {
  return text.replace(ANSI_PATTERN, '')
}

/** Display width of one code point, counting CJK/emoji as two columns. */
export function charWidth(char: string): number {
  const code = char.codePointAt(0) ?? 0
  if (code === 0) return 0
  if (code < 32 || (code >= 0x7f && code < 0xa0)) return 0
  if (code >= 0x0300 && code <= 0x036f) return 0
  if (
    (code >= 0x1100 && code <= 0x115f)
    || (code >= 0x2e80 && code <= 0x303e)
    || (code >= 0x3041 && code <= 0x33ff)
    || (code >= 0x3400 && code <= 0x4dbf)
    || (code >= 0x4e00 && code <= 0x9fff)
    || (code >= 0xa000 && code <= 0xa4cf)
    || (code >= 0xac00 && code <= 0xd7a3)
    || (code >= 0xf900 && code <= 0xfaff)
    || (code >= 0xfe30 && code <= 0xfe4f)
    || (code >= 0xff00 && code <= 0xff60)
    || (code >= 0xffe0 && code <= 0xffe6)
    || (code >= 0x1f300 && code <= 0x1faff)
    || (code >= 0x20000 && code <= 0x3fffd)
  ) return 2
  return 1
}

/** Visible (uncolored) width of a string. */
export function visibleWidth(text: string): number {
  let width = 0
  for (const char of stripAnsi(text)) width += charWidth(char)
  return width
}

/** Clip a colored string to `max` visible columns, preserving ANSI escapes. */
export function truncateAnsi(text: string, max: number): string {
  if (max <= 0) return '\x1b[0m'
  let result = ''
  let width = 0
  let index = 0
  while (index < text.length) {
    if (text[index] === '\x1b') {
      // eslint-disable-next-line no-control-regex
      const match = /^\x1b\[[0-9;?]*[A-Za-z]/.exec(text.slice(index))
      if (match) {
        result += match[0]
        index += match[0].length
        continue
      }
    }
    const code = text.codePointAt(index)!
    const char = String.fromCodePoint(code)
    const next = width + charWidth(char)
    if (next > max) break
    result += char
    width = next
    index += char.length
  }
  return `${result}\x1b[0m`
}

/** Trim a plain or colored string to `max` visible columns with an ellipsis. */
export function clip(text: string, max: number): string {
  if (visibleWidth(text) <= max) return text
  return `${truncateAnsi(text, Math.max(0, max - 1))}…`
}

/** Pad `text` on the right to `width` visible columns. */
export function padRight(text: string, width: number): string {
  const gap = width - visibleWidth(text)
  return gap > 0 ? text + ' '.repeat(gap) : text
}

/** Pad `text` on the left to `width` visible columns. */
export function padLeft(text: string, width: number): string {
  const gap = width - visibleWidth(text)
  return gap > 0 ? ' '.repeat(gap) + text : text
}

/**
 * Wrap plain (or colored) text to a display width. Breaks at spaces when
 * possible and falls back to breaking anywhere for CJK text.
 */
export function wrapText(text: string, width: number): string[] {
  const lines: string[] = []
  const limit = Math.max(1, width)
  for (const raw of text.replace(/\r/g, '').split('\n')) {
    if (raw === '') {
      lines.push('')
      continue
    }
    let line = ''
    let lineWidth = 0
    let lastSpace = -1 // code-unit index into `line`
    for (const char of raw) {
      const charW = charWidth(char)
      if (lineWidth + charW > limit && lineWidth > 0) {
        if (lastSpace > 0) {
          const rest = line.slice(lastSpace + 1)
          lines.push(line.slice(0, lastSpace))
          line = rest
          lineWidth = visibleWidth(line)
        } else {
          lines.push(line)
          line = ''
          lineWidth = 0
        }
        lastSpace = -1
      }
      if (char === ' ') lastSpace = line.length
      line += char
      lineWidth += charW
    }
    lines.push(line)
  }
  return lines
}

/**
 * Wrap a single line at spaces without breaking words when possible; used for
 * prose blocks so markdown output does not split identifiers.
 */
export function wrapProse(text: string, width: number): string[] {
  const limit = Math.max(1, width)
  const lines: string[] = []
  for (const raw of text.replace(/\r/g, '').split('\n')) {
    if (raw === '') {
      lines.push('')
      continue
    }
    let line = ''
    for (const word of raw.split(/(\s+)/)) {
      if (word === '') continue
      const next = line + word
      if (visibleWidth(next) > limit && visibleWidth(line) > 0) {
        lines.push(line.trimEnd())
        line = word.trimStart()
      } else {
        line = next
      }
      // A single very long token (URL, path) still has to be hard-broken.
      while (visibleWidth(line) > limit) {
        const head = truncateAnsi(line, limit)
        lines.push(head)
        line = line.slice(stripAnsi(head).length)
      }
    }
    lines.push(line.trimEnd())
  }
  return lines
}

/** Shorten a one-line preview, collapsing whitespace. */
export function oneLine(text: string, max = Infinity): string {
  const collapsed = text.replace(/\s+/g, ' ').trim()
  return max === Infinity ? collapsed : clip(collapsed, max)
}

/** Format a token count compactly (1234 -> 1.2k). */
export function formatTokens(count: number | undefined): string {
  if (!count) return '0'
  if (count < 1000) return String(count)
  if (count < 1_000_000) return `${(count / 1000).toFixed(count < 10_000 ? 1 : 0)}k`
  return `${(count / 1_000_000).toFixed(1)}m`
}

/** Human phrase for a relative age: `just now`, `5m ago`, `2d ago`. */
export function formatAgo(timestamp: number, now = Date.now()): string {
  const age = formatAge(timestamp, now)
  return age === 'now' ? 'just now' : `${age} ago`
}

/** Relative age such as `now`, `5m`, `3h`, `2d`. */
export function formatAge(timestamp: number, now = Date.now()): string {
  const diff = Math.max(0, now - timestamp)
  const minutes = Math.floor(diff / 60_000)
  if (minutes < 1) return 'now'
  if (minutes < 60) return `${minutes}m`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}h`
  const days = Math.floor(hours / 24)
  if (days < 7) return `${days}d`
  if (days < 30) return `${Math.floor(days / 7)}w`
  if (days < 365) return `${Math.floor(days / 30)}mo`
  return `${Math.floor(days / 365)}y`
}

// --- styled character runs --------------------------------------------------
//
// `markdown.ts` treats text as a list of styled characters so wrapping can
// happen without ever splitting an ANSI escape. `paint` collapses runs back
// into escape sequences for the terminal.

/** A styling function such as `bold` or a custom truecolor wrapper. */
export type Style = (text: string) => string

/** Identity style: no escape sequences. */
export const identity: Style = text => text

/** One display character with the style that applies to it. */
export interface StyledChar {
  char: string
  style: Style
}

/** Strip existing ANSI sequences and control characters from untrusted text. */
export function sanitize(text: string): string {
  // eslint-disable-next-line no-control-regex
  return stripAnsi(text).replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')
}

/** Convert a plain string into styled characters sharing one style. */
export function toStyled(text: string, style: Style = identity): StyledChar[] {
  return [...sanitize(text)].map(char => ({ char, style }))
}

/** Collapse styled characters into a string of ANSI-styled runs. */
export function paint(chars: StyledChar[]): string {
  let result = ''
  let index = 0
  while (index < chars.length) {
    const style = chars[index]!.style
    let run = ''
    while (index < chars.length && chars[index]!.style === style) {
      run += chars[index]!.char
      index += 1
    }
    result += style(run)
  }
  return result
}

/**
 * Wrap styled characters to a display width. Prefers spaces as break points
 * and hard-breaks long tokens such as paths or CJK runs.
 */
export function wrapStyled(chars: StyledChar[], width: number): StyledChar[][] {
  const limit = Math.max(1, width)
  const rows: StyledChar[][] = []
  let row: StyledChar[] = []
  let rowWidth = 0
  let lastSpace = -1
  for (const item of chars) {
    if (item.char === '\n') {
      rows.push(row)
      row = []
      rowWidth = 0
      lastSpace = -1
      continue
    }
    const charW = charWidth(item.char)
    if (rowWidth + charW > limit && rowWidth > 0) {
      if (lastSpace > 0) {
        const rest = row.slice(lastSpace + 1)
        rows.push(row.slice(0, lastSpace))
        row = rest
        rowWidth = rest.reduce((sum, char) => sum + charWidth(char.char), 0)
      } else {
        rows.push(row)
        row = []
        rowWidth = 0
      }
      lastSpace = -1
    }
    if (item.char === ' ') lastSpace = row.length
    row.push(item)
    rowWidth += charW
  }
  rows.push(row)
  return rows
}
