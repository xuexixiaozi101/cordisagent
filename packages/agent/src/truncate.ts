/**
 * Tool-output truncation primitives, ported from Pi's `core/tools/truncate.ts`.
 *
 * Two independent limits decide truncation - line count and byte count, and
 * whichever is hit first wins. `truncateHead` keeps the beginning (file reads,
 * search results); `truncateTail` keeps the end (shell output, where errors and
 * final results usually live); `truncateMiddle` keeps both ends and marks the
 * middle (MCP and script output). None of them returns a partial line except the
 * documented tail edge case, and all cut on UTF-8 character boundaries.
 *
 * @module @cordisjs/plugin-agent/truncate
 */

export const DEFAULT_MAX_LINES = 2000
export const DEFAULT_MAX_BYTES = 50 * 1024
/** Maximum characters kept from one grep match line. */
export const GREP_MAX_LINE_LENGTH = 500

export interface TruncationOptions {
  /** Maximum number of lines. Default {@link DEFAULT_MAX_LINES}. */
  maxLines?: number
  /** Maximum number of bytes. Default {@link DEFAULT_MAX_BYTES}. */
  maxBytes?: number
}

export interface TruncationResult {
  /** The truncated content. */
  content: string
  truncated: boolean
  /** Which limit was hit, or `null` when nothing was truncated. */
  truncatedBy: 'lines' | 'bytes' | null
  totalLines: number
  totalBytes: number
  outputLines: number
  outputBytes: number
  /** Whether the last line was partially truncated (tail edge case only). */
  lastLinePartial: boolean
  /** Whether the first line alone exceeds the byte limit (head only). */
  firstLineExceedsLimit: boolean
  maxLines: number
  maxBytes: number
}

export interface MiddleTruncationResult {
  /** Start and end of the content with a `…N chars truncated…` marker between them. */
  content: string
  truncated: boolean
  /** Characters left out. */
  removedChars: number
  totalBytes: number
  totalLines: number
}

function splitLinesForCounting(content: string): string[] {
  if (content.length === 0) return []
  const lines = content.split('\n')
  if (content.endsWith('\n')) lines.pop()
  return lines
}

/** Format a byte count as `B`, `KB`, or `MB`. */
export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`
}

function result(
  content: string,
  truncated: boolean,
  truncatedBy: 'lines' | 'bytes' | null,
  extra: Partial<TruncationResult>,
): TruncationResult {
  const totalLines = extra.totalLines ?? 0
  const totalBytes = extra.totalBytes ?? Buffer.byteLength(content, 'utf-8')
  const outputLines = extra.outputLines ?? totalLines
  const outputBytes = extra.outputBytes ?? totalBytes
  const maxLines = extra.maxLines ?? DEFAULT_MAX_LINES
  const maxBytes = extra.maxBytes ?? DEFAULT_MAX_BYTES
  return {
    content,
    truncated,
    truncatedBy,
    totalLines,
    totalBytes,
    outputLines,
    outputBytes,
    lastLinePartial: extra.lastLinePartial ?? false,
    firstLineExceedsLimit: extra.firstLineExceedsLimit ?? false,
    maxLines,
    maxBytes,
  }
}

/** Keep the first N lines/bytes; never returns a partial line. */
export function truncateHead(content: string, options: TruncationOptions = {}): TruncationResult {
  const maxLines = options.maxLines ?? DEFAULT_MAX_LINES
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES

  const totalBytes = Buffer.byteLength(content, 'utf-8')
  const lines = splitLinesForCounting(content)
  const totalLines = lines.length

  if (totalLines <= maxLines && totalBytes <= maxBytes) {
    return result(content, false, null, { totalLines, totalBytes, outputLines: totalLines, outputBytes: totalBytes, maxLines, maxBytes })
  }

  // A single first line larger than the whole byte budget cannot be shown.
  if (Buffer.byteLength(lines[0] ?? '', 'utf-8') > maxBytes) {
    return result('', true, 'bytes', {
      totalLines,
      totalBytes,
      outputLines: 0,
      outputBytes: 0,
      firstLineExceedsLimit: true,
      maxLines,
      maxBytes,
    })
  }

  const kept: string[] = []
  let bytes = 0
  let truncatedBy: 'lines' | 'bytes' = 'lines'
  for (let i = 0; i < lines.length && i < maxLines; i++) {
    const lineBytes = Buffer.byteLength(lines[i], 'utf-8') + (i > 0 ? 1 : 0)
    if (bytes + lineBytes > maxBytes) {
      truncatedBy = 'bytes'
      break
    }
    kept.push(lines[i])
    bytes += lineBytes
  }
  if (kept.length >= maxLines && bytes <= maxBytes) truncatedBy = 'lines'

  const outputContent = kept.join('\n')
  return result(outputContent, true, truncatedBy, {
    totalLines,
    totalBytes,
    outputLines: kept.length,
    outputBytes: Buffer.byteLength(outputContent, 'utf-8'),
    maxLines,
    maxBytes,
  })
}

/** Keep the last N lines/bytes; may return a partial first line. */
export function truncateTail(content: string, options: TruncationOptions = {}): TruncationResult {
  const maxLines = options.maxLines ?? DEFAULT_MAX_LINES
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES

  const totalBytes = Buffer.byteLength(content, 'utf-8')
  const lines = splitLinesForCounting(content)
  const totalLines = lines.length

  if (totalLines <= maxLines && totalBytes <= maxBytes) {
    return result(content, false, null, { totalLines, totalBytes, outputLines: totalLines, outputBytes: totalBytes, maxLines, maxBytes })
  }

  const kept: string[] = []
  let bytes = 0
  let truncatedBy: 'lines' | 'bytes' = 'lines'
  let lastLinePartial = false
  for (let i = lines.length - 1; i >= 0 && kept.length < maxLines; i--) {
    const lineBytes = Buffer.byteLength(lines[i], 'utf-8') + (kept.length > 0 ? 1 : 0)
    if (bytes + lineBytes > maxBytes) {
      truncatedBy = 'bytes'
      if (kept.length === 0) {
        // Even one line does not fit: keep the tail of that line.
        const partial = truncateStringToBytesFromEnd(lines[i], maxBytes)
        kept.unshift(partial)
        bytes = Buffer.byteLength(partial, 'utf-8')
        lastLinePartial = true
      }
      break
    }
    kept.unshift(lines[i])
    bytes += lineBytes
  }
  if (kept.length >= maxLines && bytes <= maxBytes) truncatedBy = 'lines'

  const outputContent = kept.join('\n')
  return result(outputContent, true, truncatedBy, {
    totalLines,
    totalBytes,
    outputLines: kept.length,
    outputBytes: Buffer.byteLength(outputContent, 'utf-8'),
    lastLinePartial,
    maxLines,
    maxBytes,
  })
}

/** Keep the start and end of `content`, replacing the middle with a marker. */
export function truncateMiddle(content: string, maxBytes: number): MiddleTruncationResult {
  const buf = Buffer.from(content, 'utf-8')
  const totalLines = splitLinesForCounting(content).length
  if (buf.length <= maxBytes) {
    return { content, truncated: false, removedChars: 0, totalBytes: buf.length, totalLines }
  }

  const isBoundary = (index: number): boolean => index >= buf.length || (buf[index] & 0xc0) !== 0x80
  const headEnd = (() => {
    let index = Math.floor(maxBytes / 2)
    while (index > 0 && !isBoundary(index)) index--
    return index
  })()
  const tailStart = (() => {
    let index = buf.length - (maxBytes - Math.floor(maxBytes / 2))
    while (index < buf.length && !isBoundary(index)) index++
    return index
  })()
  const head = buf.subarray(0, headEnd).toString('utf-8')
  const tail = buf.subarray(tailStart).toString('utf-8')
  const removedChars = Array.from(buf.subarray(headEnd, tailStart).toString('utf-8')).length
  return {
    content: `${head}…${removedChars} chars truncated…${tail}`,
    truncated: true,
    removedChars,
    totalBytes: buf.length,
    totalLines,
  }
}

/** Truncate one line to `maxChars`, appending a `[truncated]` suffix. */
export function truncateLine(line: string, maxChars: number = GREP_MAX_LINE_LENGTH): { text: string; wasTruncated: boolean } {
  if (line.length <= maxChars) return { text: line, wasTruncated: false }
  return { text: `${line.slice(0, maxChars)}... [truncated]`, wasTruncated: true }
}

/** Truncate a string to a byte budget counted from its end. */
function truncateStringToBytesFromEnd(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, 'utf-8')
  if (buf.length <= maxBytes) return text
  let start = buf.length - maxBytes
  while (start < buf.length && (buf[start] & 0xc0) === 0x80) start++
  return buf.subarray(start).toString('utf-8')
}
