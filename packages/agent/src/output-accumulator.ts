/**
 * Streaming, bounded-memory output buffer, ported from Pi's
 * `core/tools/output-accumulator.ts`.
 *
 * Shell tools stream chunks as they arrive. The accumulator keeps only a decoded
 * tail for display snapshots, and once the output passes the line/byte limit it
 * lazily opens a temp file and writes the full raw output there. The model sees
 * the truncated snapshot plus the temp-file path; a program can later read the
 * full output.
 *
 * @module @cordisjs/plugin-agent/output-accumulator
 */

import type { WriteStream } from 'node:fs'
import { open } from 'node:fs/promises'
import { createOutputFileStream } from './output-files.ts'
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, truncateTail, type TruncationResult } from './truncate.ts'

export interface OutputAccumulatorOptions {
  maxLines?: number
  maxBytes?: number
  tempFilePrefix?: string
}

export interface OutputSnapshot {
  content: string
  truncation: TruncationResult
  fullOutputPath?: string
}

export interface FullOutput {
  content: string
  /** Whether `content` omits part of the output. */
  truncated: boolean
}

export class OutputAccumulator {
  private readonly maxLines: number
  private readonly maxBytes: number
  private readonly maxRollingBytes: number
  private readonly tempFilePrefix: string
  private readonly decoder = new TextDecoder()

  private rawChunks: Buffer[] = []
  private tailText = ''
  private tailBytes = 0
  private tailStartsAtLineBoundary = true
  private totalRawBytes = 0
  private totalDecodedBytes = 0
  private completedLines = 0
  private totalLines = 0
  private currentLineBytes = 0
  private hasOpenLine = false
  private finished = false

  private tempFilePath: string | undefined
  private tempFileStream: WriteStream | undefined

  constructor(options: OutputAccumulatorOptions = {}) {
    this.maxLines = options.maxLines ?? DEFAULT_MAX_LINES
    this.maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES
    this.maxRollingBytes = Math.max(this.maxBytes * 2, 1)
    this.tempFilePrefix = options.tempFilePrefix ?? 'cordis-output'
  }

  append(data: Buffer): void {
    if (this.finished) throw new Error('cannot append to a finished output accumulator')
    this.totalRawBytes += data.length
    this.appendDecodedText(this.decoder.decode(data, { stream: true }))

    if (this.tempFileStream || this.shouldUseTempFile()) {
      this.ensureTempFile()
      this.tempFileStream?.write(data)
    } else if (data.length > 0) {
      this.rawChunks.push(data)
    }
  }

  finish(): void {
    if (this.finished) return
    this.finished = true
    this.appendDecodedText(this.decoder.decode())
    if (this.shouldUseTempFile()) this.ensureTempFile()
  }

  snapshot(options: { persistIfTruncated?: boolean } = {}): OutputSnapshot {
    const tailTruncation = truncateTail(this.getSnapshotText(), {
      maxLines: this.maxLines,
      maxBytes: this.maxBytes,
    })
    const truncated = this.totalLines > this.maxLines || this.totalDecodedBytes > this.maxBytes
    const truncatedBy = truncated
      ? (tailTruncation.truncatedBy ?? (this.totalDecodedBytes > this.maxBytes ? 'bytes' : 'lines'))
      : null
    const truncation: TruncationResult = {
      ...tailTruncation,
      truncated,
      truncatedBy,
      totalLines: this.totalLines,
      totalBytes: this.totalDecodedBytes,
      maxLines: this.maxLines,
      maxBytes: this.maxBytes,
    }
    if (options.persistIfTruncated && truncation.truncated) this.ensureTempFile()
    return { content: truncation.content, truncation, fullOutputPath: this.tempFilePath }
  }

  async closeTempFile(): Promise<void> {
    if (!this.tempFileStream) return
    const stream = this.tempFileStream
    this.tempFileStream = undefined
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => {
        stream.off('finish', onFinish)
        reject(error)
      }
      const onFinish = () => {
        stream.off('error', onError)
        resolve()
      }
      stream.once('error', onError)
      stream.once('finish', onFinish)
      stream.end()
    })
  }

  /**
   * The complete output, for callers that can take more than the display
   * snapshot. Call after `finish()` and `closeTempFile()`. Output longer than
   * `maxBytes` keeps its first and last `maxBytes / 2` bytes with a marker.
   */
  async readFullOutput(maxBytes: number): Promise<FullOutput> {
    if (!this.tempFilePath) {
      return { content: new TextDecoder().decode(Buffer.concat(this.rawChunks)), truncated: false }
    }
    const file = await open(this.tempFilePath, 'r')
    try {
      const size = (await file.stat()).size
      if (size <= maxBytes) {
        return { content: new TextDecoder().decode(await file.readFile()), truncated: false }
      }
      const headBytes = Math.floor(maxBytes / 2)
      const tailBytes = maxBytes - headBytes
      const head = Buffer.alloc(headBytes)
      const tail = Buffer.alloc(tailBytes)
      await file.read(head, 0, headBytes, 0)
      await file.read(tail, 0, tailBytes, size - tailBytes)
      const headText = new TextDecoder().decode(head, { stream: true })
      let tailStart = 0
      while (tailStart < tail.length && (tail[tailStart] & 0xc0) === 0x80) tailStart++
      const tailText = new TextDecoder().decode(tail.subarray(tailStart))
      const omitted = size - headBytes - tailBytes
      return { content: `${headText}\n\n[... ${omitted} bytes omitted ...]\n\n${tailText}`, truncated: true }
    } finally {
      await file.close()
    }
  }

  getLastLineBytes(): number {
    return this.currentLineBytes
  }

  private appendDecodedText(text: string): void {
    if (text.length === 0) return
    const bytes = Buffer.byteLength(text, 'utf-8')
    this.totalDecodedBytes += bytes
    this.tailText += text
    this.tailBytes += bytes
    if (this.tailBytes > this.maxRollingBytes * 2) this.trimTail()

    let newlines = 0
    let lastNewline = -1
    for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) {
      newlines++
      lastNewline = i
    }
    if (newlines === 0) {
      this.currentLineBytes += bytes
      this.hasOpenLine = true
    } else {
      this.completedLines += newlines
      const tail = text.slice(lastNewline + 1)
      this.currentLineBytes = Buffer.byteLength(tail, 'utf-8')
      this.hasOpenLine = tail.length > 0
    }
    this.totalLines = this.completedLines + (this.hasOpenLine ? 1 : 0)
  }

  private trimTail(): void {
    const buffer = Buffer.from(this.tailText, 'utf-8')
    if (buffer.length <= this.maxRollingBytes) {
      this.tailBytes = buffer.length
      return
    }
    let start = buffer.length - this.maxRollingBytes
    while (start < buffer.length && (buffer[start] & 0xc0) === 0x80) start++
    this.tailStartsAtLineBoundary = start === 0 ? this.tailStartsAtLineBoundary : buffer[start - 1] === 0x0a
    this.tailText = buffer.subarray(start).toString('utf-8')
    this.tailBytes = Buffer.byteLength(this.tailText, 'utf-8')
  }

  private getSnapshotText(): string {
    if (this.tailStartsAtLineBoundary) return this.tailText
    const firstNewline = this.tailText.indexOf('\n')
    return firstNewline === -1 ? this.tailText : this.tailText.slice(firstNewline + 1)
  }

  private shouldUseTempFile(): boolean {
    return (
      this.totalRawBytes > this.maxBytes || this.totalDecodedBytes > this.maxBytes || this.totalLines > this.maxLines
    )
  }

  private ensureTempFile(): void {
    if (this.tempFilePath) return
    const { path, stream } = createOutputFileStream(this.tempFilePrefix, '.log')
    this.tempFilePath = path
    this.tempFileStream = stream
    for (const chunk of this.rawChunks) this.tempFileStream.write(chunk)
    this.rawChunks = []
  }
}
