/**
 * Output files, ported from Pi's `utils/output-files.ts`. Truncated tool output
 * and other large artifacts (images, full script output) are written here so the
 * model can read them later without them counting against the context window.
 * Every output file goes through this module, so the storage location (today the
 * OS temp directory) can change in one place.
 *
 * @module @cordisjs/plugin-agent/output-files
 */

import { randomBytes } from 'node:crypto'
import { createWriteStream, type WriteStream } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** Output can carry private data, so only the user may read it. */
export const OUTPUT_FILE_MODE = 0o600

/** A new, unused path: `<dir>/<prefix>-<random hex><extension>`. */
function createOutputFilePath(prefix: string, extension: string): string {
  return join(tmpdir(), `${prefix}-${randomBytes(8).toString('hex')}${extension}`)
}

/** Write `data` to a new output file and return its path. */
export async function writeOutputFile(prefix: string, extension: string, data: string | Uint8Array): Promise<string> {
  const path = createOutputFilePath(prefix, extension)
  // `wx` never follows a link someone else placed at the path.
  await writeFile(path, data, { mode: OUTPUT_FILE_MODE, flag: 'wx' })
  return path
}

/** Open a new output file for streamed output. */
export function createOutputFileStream(prefix: string, extension: string): { path: string; stream: WriteStream } {
  const path = createOutputFilePath(prefix, extension)
  return { path, stream: createWriteStream(path, { mode: OUTPUT_FILE_MODE, flags: 'wx' }) }
}
