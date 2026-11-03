import { describe, expect, it } from 'vitest'
import {
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
  formatSize,
  truncateHead,
  truncateLine,
  truncateMiddle,
  truncateTail,
} from '../src/index.js'

describe('truncate primitives', () => {
  it('leaves content under both limits unchanged', () => {
    const result = truncateHead('a\nb\nc')
    expect(result.truncated).toBe(false)
    expect(result.truncatedBy).toBeNull()
    expect(result.content).toBe('a\nb\nc')
    expect(result.totalLines).toBe(3)
  })

  it('keeps the head and reports the limiting dimension', () => {
    const content = Array.from({ length: 10 }, (_, index) => `line ${index + 1}`).join('\n')
    const byLines = truncateHead(content, { maxLines: 3 })
    expect(byLines.content).toBe('line 1\nline 2\nline 3')
    expect(byLines.truncatedBy).toBe('lines')
    expect(byLines.totalLines).toBe(10)
    expect(byLines.outputLines).toBe(3)

    const byBytes = truncateHead(content, { maxBytes: 14 })
    expect(byBytes.truncated).toBe(true)
    expect(byBytes.truncatedBy).toBe('bytes')
    // Complete lines only: "line 1" is 6 bytes, adding "\nline 2" would be 13, "\nline 3" pushes past 14.
    expect(byBytes.content).toBe('line 1\nline 2')
  })

  it('reports a first line that exceeds the byte budget', () => {
    const result = truncateHead('x'.repeat(100), { maxBytes: 10 })
    expect(result.firstLineExceedsLimit).toBe(true)
    expect(result.content).toBe('')
    expect(result.truncatedBy).toBe('bytes')
  })

  it('keeps the tail, which is where errors usually are', () => {
    const content = Array.from({ length: 10 }, (_, index) => `line ${index + 1}`).join('\n')
    const result = truncateTail(content, { maxLines: 3 })
    expect(result.content).toBe('line 8\nline 9\nline 10')
    expect(result.truncatedBy).toBe('lines')
    expect(result.outputLines).toBe(3)
  })

  it('returns a partial line when a single line exceeds the byte budget', () => {
    const result = truncateTail('short\n' + 'y'.repeat(100), { maxBytes: 10 })
    expect(result.truncated).toBe(true)
    expect(result.lastLinePartial).toBe(true)
    expect(result.content).toBe('y'.repeat(10))
  })

  it('keeps both ends with a marker in the middle', () => {
    const result = truncateMiddle('abcdefghij', 6)
    expect(result.truncated).toBe(true)
    expect(result.content).toBe('abc…4 chars truncated…hij')
    expect(result.removedChars).toBe(4)
  })

  it('cuts on UTF-8 character boundaries', () => {
    // "é" is two bytes; a naive byte cut would split it.
    const result = truncateMiddle('éééé', 4)
    expect(result.content).toBe('é…2 chars truncated…é')
  })

  it('truncates a single long line with a suffix', () => {
    const short = truncateLine('ok', 5)
    expect(short).toEqual({ text: 'ok', wasTruncated: false })
    const long = truncateLine('123456789', 5)
    expect(long.wasTruncated).toBe(true)
    expect(long.text).toBe('12345... [truncated]')
  })

  it('formats byte sizes', () => {
    expect(formatSize(10)).toBe('10B')
    expect(formatSize(2048)).toBe('2.0KB')
    expect(DEFAULT_MAX_LINES).toBe(2000)
    expect(DEFAULT_MAX_BYTES).toBe(50 * 1024)
  })
})
