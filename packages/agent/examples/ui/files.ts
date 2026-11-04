/**
 * File index and `@path` completion for the chat editor.
 *
 * The index is a one-shot scan of the working directory; ignored directories
 * keep the list small enough for fuzzy matching. Inserting a path is enough:
 * the model can read it with the normal `read` tool.
 *
 * @module examples/ui/files
 */

import { readdirSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import type { CompletionState } from './commands.ts'
import { fuzzyFilter } from './fuzzy.ts'

const IGNORED = new Set(['node_modules', '.git', '.sessions', 'dist', 'lib', 'coverage'])
const DEFAULT_MAX_FILES = 5000

/** Recursively list files below `cwd` as POSIX-style relative paths. */
export function scanFiles(cwd: string, maxFiles = DEFAULT_MAX_FILES): string[] {
  const files: string[] = []
  const walk = (dir: string): void => {
    if (files.length >= maxFiles) return
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (files.length >= maxFiles) return
      if (entry.name.startsWith('.') && entry.name !== '.env.example') continue
      if (entry.isDirectory()) {
        if (IGNORED.has(entry.name)) continue
        walk(join(dir, entry.name))
        continue
      }
      if (!entry.isFile()) continue
      files.push(relative(cwd, join(dir, entry.name)).split(sep).join('/'))
    }
  }
  walk(cwd)
  return files.sort((a, b) => a.localeCompare(b))
}

/** Build a fuzzy `@path` completion menu for the token ending at the cursor. */
export function fileCompletionState(
  text: string,
  cursor: number,
  files: string[],
  maxItems = 30,
): CompletionState | undefined {
  if (cursor !== text.length) return undefined
  const before = text.slice(0, cursor)
  const match = /(^|\s)@([^\s]*)$/.exec(before)
  if (!match) return undefined
  const query = match[2] ?? ''
  const start = before.length - query.length - 1
  const matches = query ? fuzzyFilter(files, query, file => file) : files
  if (matches.length === 0) return undefined
  return {
    phase: 'file',
    start,
    end: cursor,
    query,
    items: matches.slice(0, maxItems).map(file => ({
      value: `@${file}`,
      label: file,
      description: 'file',
      phase: 'file',
    })),
    index: 0,
  }
}
