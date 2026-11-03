import { readFileSync, rmSync } from 'node:fs'
import { afterEach, describe, expect, it } from 'vitest'
import { OutputAccumulator } from '../src/index.js'

const tempFiles: string[] = []

afterEach(() => {
  for (const path of tempFiles.splice(0)) rmSync(path, { force: true })
})

describe('OutputAccumulator', () => {
  it('keeps a tail snapshot without spilling when under the limits', () => {
    const accumulator = new OutputAccumulator({ maxLines: 10, maxBytes: 1024 })
    accumulator.append(Buffer.from('hello\nworld\n'))
    accumulator.finish()
    const snapshot = accumulator.snapshot()
    expect(snapshot.truncation.truncated).toBe(false)
    expect(snapshot.content).toBe('hello\nworld\n')
    expect(snapshot.fullOutputPath).toBeUndefined()
  })

  it('spills the full output to a temp file once truncated', async () => {
    const accumulator = new OutputAccumulator({ maxLines: 3, maxBytes: 1024, tempFilePrefix: 'cordis-test' })
    accumulator.append(Buffer.from('a\nb\nc\nd\ne\n'))
    accumulator.finish()
    const snapshot = accumulator.snapshot({ persistIfTruncated: true })
    expect(snapshot.truncation.truncated).toBe(true)
    expect(snapshot.truncation.truncatedBy).toBe('lines')
    expect(snapshot.truncation.totalLines).toBe(5)
    expect(snapshot.content).toBe('c\nd\ne')
    expect(snapshot.fullOutputPath).toBeDefined()
    tempFiles.push(snapshot.fullOutputPath!)

    await accumulator.closeTempFile()
    expect(readFileSync(snapshot.fullOutputPath!, 'utf8')).toBe('a\nb\nc\nd\ne\n')
  })

  it('reads back the full output with a head/tail window when readFullOutput is bounded', async () => {
    const accumulator = new OutputAccumulator({ maxLines: 10, maxBytes: 8, tempFilePrefix: 'cordis-test' })
    accumulator.append(Buffer.from('0123456789'))
    accumulator.finish()
    const snapshot = accumulator.snapshot({ persistIfTruncated: true })
    expect(snapshot.fullOutputPath).toBeDefined()
    tempFiles.push(snapshot.fullOutputPath!)
    await accumulator.closeTempFile()

    const full = await accumulator.readFullOutput(1024)
    expect(full.truncated).toBe(false)
    expect(full.content).toBe('0123456789')

    const windowed = await accumulator.readFullOutput(4)
    expect(windowed.truncated).toBe(true)
    expect(windowed.content).toContain('bytes omitted')
  })
})
