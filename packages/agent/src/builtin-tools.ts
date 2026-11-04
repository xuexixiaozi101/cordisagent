/**
 * Built-in agent tools: time, filesystem, and shell. Mount the
 * {@link builtinTools} plugin to give an agent `get_time`, `read`, `bash`,
 * `edit`, `write`, `grep`, `find`, and `ls`, or call
 * {@link createBuiltinTools} to register the definitions yourself.
 *
 * Relative paths resolve against `cwd` (the process working directory by
 * default); `grep` and `find` skip `node_modules` and `.git`.
 *
 * @module @cordisjs/plugin-agent/builtin-tools
 */

import { spawn, spawnSync } from 'node:child_process'
import { promises as fs } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { Context } from 'cordis'
import { FileMutationQueue } from './file-mutation-queue.ts'
import { OutputAccumulator, type OutputSnapshot } from './output-accumulator.ts'
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, formatSize, truncateHead } from './truncate.ts'
import type { ToolDefinition, ToolResult } from './types.ts'

/** Tunables for the built-in tool set. */
export interface BuiltinToolsConfig {
  /** Directory that relative paths resolve against. Default `process.cwd()`. */
  cwd?: string
  /** Byte cap on one `read` response. Default 262144 (256 KiB). */
  maxReadBytes?: number
  /** Line cap on one `read` response when `limit` is omitted. Default 2000. */
  maxReadLines?: number
  /** Largest file `read` will load; larger files error. Default 5242880 (5 MiB). */
  maxReadFileBytes?: number
  /** Default `bash` timeout in milliseconds. Default 120000. */
  bashTimeoutMs?: number
  /** @deprecated Use `bashMaxOutputBytes`; kept as a fallback. */
  bashMaxBuffer?: number
  /** Byte cap per bash stream before the full output spills to a temp file. Default 50 KiB. */
  bashMaxOutputBytes?: number
  /** Line cap per bash stream before the full output spills to a temp file. Default 2000. */
  bashMaxOutputLines?: number
  /** Directory names skipped by `grep`, `find`, and recursive `ls`. Default `node_modules`, `.git`. */
  ignoredDirs?: string[]
}

const DEFAULT_MAX_READ_BYTES = 262_144
const DEFAULT_MAX_READ_LINES = 2_000
const DEFAULT_MAX_READ_FILE_BYTES = 5_242_880
const DEFAULT_BASH_TIMEOUT_MS = 120_000
const DEFAULT_IGNORED_DIRS = ['node_modules', '.git']
const DEFAULT_MAX_RESULTS = 100
const DEFAULT_LIST_RESULTS = 500
const MAX_SCAN_FILE_BYTES = 2_097_152
const MAX_FIND_SCAN = 10_000

type EntryType = 'file' | 'dir'

interface WalkEntry {
  path: string
  type: EntryType
}

interface ListEntry {
  rel: string
  name: string
  type: 'file' | 'dir' | 'link'
  size: number
  mtime: number
  mode: number
}

interface ShellResult {
  code: number | null
  signal: string | null
  error?: Error
  timedOut: boolean
}

interface ShellOptions {
  cwd: string
  timeout: number
  signal: AbortSignal
  stdin?: string
  env?: NodeJS.ProcessEnv
  stdout: OutputAccumulator
  stderr: OutputAccumulator
}

/** Build the built-in tool definitions, bound to one working directory. */
export function createBuiltinTools(config: BuiltinToolsConfig = {}): ToolDefinition[] {
  const cwd = config.cwd ?? process.cwd()
  const ignoredDirs = new Set(config.ignoredDirs ?? DEFAULT_IGNORED_DIRS)
  const maxReadBytes = config.maxReadBytes ?? DEFAULT_MAX_READ_BYTES
  const maxReadLines = config.maxReadLines ?? DEFAULT_MAX_READ_LINES
  const maxReadFileBytes = config.maxReadFileBytes ?? DEFAULT_MAX_READ_FILE_BYTES
  const bashTimeoutMs = config.bashTimeoutMs ?? DEFAULT_BASH_TIMEOUT_MS
  const bashMaxOutputBytes = config.bashMaxOutputBytes ?? config.bashMaxBuffer ?? DEFAULT_MAX_BYTES
  const bashMaxOutputLines = config.bashMaxOutputLines ?? DEFAULT_MAX_LINES
  const mutations = new FileMutationQueue()

  return [
    timeTool(),
    readTool(cwd, maxReadBytes, maxReadLines, maxReadFileBytes),
    bashTool(cwd, bashTimeoutMs, bashMaxOutputBytes, bashMaxOutputLines),
    editTool(cwd, mutations),
    writeTool(cwd, mutations),
    grepTool(cwd, ignoredDirs),
    findTool(cwd, ignoredDirs),
    lsTool(cwd, ignoredDirs),
  ]
}

/** Register every built-in tool on `ctx.tools`. */
export const builtinTools = {
  name: 'builtin-tools',
  inject: ['tools'],
  apply(ctx: Context, config: BuiltinToolsConfig = {}): void {
    for (const tool of createBuiltinTools(config)) ctx.tools.register(tool)
  },
}

function timeTool(): ToolDefinition {
  return {
    name: 'get_time',
    description: 'Return the current time, optionally in a named timezone and as ISO-8601 or Unix epoch seconds.',
    parameters: {
      type: 'object',
      properties: {
        timezone: { type: 'string', description: 'IANA timezone, e.g. "Asia/Shanghai". Default "UTC".' },
        format: { type: 'string', enum: ['iso', 'epoch'], description: 'Output format. Default "iso".' },
      },
      required: [],
    },
    parallel: true,
    execute(args) {
      const input = parseArgs<{ timezone?: unknown; format?: unknown }>(args, ['timezone', 'format'])
      const timezone = optionalString(input.timezone, 'timezone', 'UTC')
      const format = optionalString(input.format, 'format', 'iso')
      const now = new Date()
      if (format === 'epoch') return { content: String(Math.floor(now.getTime() / 1000)) }
      if (format !== 'iso') return failure(`unknown format "${format}"; use "iso" or "epoch"`)
      try {
        return { content: formatZonedIso(now, timezone) }
      } catch (error) {
        return failure(`invalid timezone "${timezone}": ${message(error)}`)
      }
    },
  }
}

function readTool(cwd: string, maxBytes: number, maxLines: number, maxFileBytes: number): ToolDefinition {
  return {
    name: 'read',
    description: 'Read a UTF-8 text file as numbered lines. Reports the total line count and whether output was truncated.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'File path, absolute or relative to cwd.' },
        offset: { type: 'integer', description: 'First line to return (1-based). Default 1.' },
        limit: { type: 'integer', description: 'Maximum number of lines to return.' },
        cwd: { type: 'string', description: 'Working directory for resolving path. Default the tool working directory.' },
      },
      required: ['path'],
    },
    parallel: true,
    async execute(args, context) {
      const input = parseArgs<{ path?: unknown; offset?: unknown; limit?: unknown; cwd?: unknown }>(
        args,
        ['path', 'offset', 'limit', 'cwd'],
      )
      const path = requireString(input.path, 'path')
      const start = Math.max(1, optionalInteger(input.offset, 'offset', 1))
      const limit = Math.max(1, optionalInteger(input.limit, 'limit', maxLines))
      const file = resolvePath(resolveBase(context.cwd ?? cwd, input), path)

      const stat = await fs.stat(file).catch(() => undefined)
      if (!stat) return failure(`cannot read "${path}": no such file`)
      if (stat.isDirectory()) return failure(`cannot read "${path}": it is a directory`)
      if (stat.size > maxFileBytes) {
        return failure(`"${path}" is ${stat.size} bytes, above the ${maxFileBytes}-byte read limit; use grep or read a smaller file`)
      }

      let buffer: Buffer
      try {
        buffer = await fs.readFile(file)
      } catch (error) {
        return failure(`cannot read "${path}": ${message(error)}`)
      }
      if (buffer.includes(0)) return failure(`cannot read "${path}": it looks like a binary file`)

      const lines = buffer.toString('utf8').split('\n')
      if (lines.at(-1) === '') lines.pop()
      const totalLines = lines.length
      if (totalLines === 0) return { content: `${path} is empty` }
      if (start > totalLines) {
        return failure(`offset ${start} is past the end of ${path} (${totalLines} lines)`)
      }

      const plannedEnd = Math.min(totalLines, start - 1 + limit)
      const width = String(totalLines).length
      let content = ''
      let shown = 0
      let truncated = false
      for (let index = start - 1; index < plannedEnd; index++) {
        const line = `${String(index + 1).padStart(width)}| ${lines[index]}\n`
        if (content.length + line.length > maxBytes) {
          truncated = true
          break
        }
        content += line
        shown += 1
      }

      const endLine = start - 1 + shown
      const more = totalLines - endLine
      if (truncated) content += `[truncated: showing lines ${start}-${endLine} of ${totalLines} at ${maxBytes} bytes]\n`
      else if (more > 0) content += `[showing lines ${start}-${endLine} of ${totalLines}, ${more} more]\n`
      return { content: content.trimEnd() }
    },
  }
}

function bashTool(cwd: string, defaultTimeout: number, maxOutputBytes: number, maxOutputLines: number): ToolDefinition {
  return {
    name: 'bash',
    description: [
      'Run a shell command with optional cwd, stdin, env, and timeout.',
      `Output is truncated to the last ${maxOutputLines} lines or ${formatSize(maxOutputBytes)} (whichever is hit first);`,
      'when truncated, the full output is saved to a temp file.',
      'Returns exitCode, stdout, and stderr separately.',
    ].join(' '),
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Shell command to execute.' },
        cwd: { type: 'string', description: 'Working directory. Default the tool working directory.' },
        timeout: { type: 'integer', description: `Timeout in milliseconds. Default ${defaultTimeout}.` },
        stdin: { type: 'string', description: 'Text piped to the command stdin, then closed.' },
        env: { type: 'object', description: 'Extra environment variables merged over process.env.', additionalProperties: { type: 'string' } },
      },
      required: ['command'],
    },
    async execute(args, context) {
      const input = parseArgs<{ command?: unknown; cwd?: unknown; timeout?: unknown; stdin?: unknown; env?: unknown }>(
        args,
        ['command', 'cwd', 'timeout', 'stdin', 'env'],
      )
      const command = requireString(input.command, 'command')
      const timeout = optionalInteger(input.timeout, 'timeout', defaultTimeout)
      const stdout = new OutputAccumulator({ maxBytes: maxOutputBytes, maxLines: maxOutputLines, tempFilePrefix: 'cordis-bash' })
      const stderr = new OutputAccumulator({ maxBytes: maxOutputBytes, maxLines: maxOutputLines, tempFilePrefix: 'cordis-bash' })

      const result = await runShell(command, {
        cwd: resolveBase(context.cwd ?? cwd, input),
        timeout,
        signal: context.signal,
        stdin: optionalString(input.stdin, 'stdin', ''),
        env: optionalEnv(input.env, 'env'),
        stdout,
        stderr,
      })
      stdout.finish()
      stderr.finish()

      const lines = [`exitCode: ${result.code === null ? 'null' : result.code}${result.signal ? ` (signal ${result.signal})` : ''}`]
      if (result.timedOut) lines.push(`timedOut: after ${timeout}ms`)
      const out = renderStream('stdout', stdout.snapshot({ persistIfTruncated: true }))
      const err = renderStream('stderr', stderr.snapshot({ persistIfTruncated: true }))
      if (out) lines.push(out)
      if (err) lines.push(err)
      if (result.error && !out && !err) lines.push(message(result.error))
      await stdout.closeTempFile()
      await stderr.closeTempFile()
      return { content: lines.join('\n'), isError: result.code !== 0 }
    },
  }
}

/** Render one truncated stream with a pointer to the full-output temp file. */
function renderStream(label: string, snapshot: OutputSnapshot): string {
  const text = snapshot.content.trimEnd()
  if (!text) return ''
  const truncation = snapshot.truncation
  if (!truncation.truncated) return `${label}:\n${text}`
  const startLine = truncation.totalLines - truncation.outputLines + 1
  const endLine = truncation.totalLines
  const limit = truncation.truncatedBy === 'bytes' ? ` (${formatSize(truncation.maxBytes)} limit)` : ''
  const where = snapshot.fullOutputPath ? `. Full output: ${snapshot.fullOutputPath}` : ''
  return `${label}:\n${text}\n\n[Showing lines ${startLine}-${endLine} of ${truncation.totalLines}${limit}${where}]`
}

function editTool(cwd: string, mutations: FileMutationQueue): ToolDefinition {
  return {
    name: 'edit',
    description: 'Replace text in a file and return a diff. Exact text requires a unique match unless replaceAll; regex is supported.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'File path, absolute or relative to cwd.' },
        oldText: { type: 'string', description: 'Exact text, or a regular expression when regex is true.' },
        newText: { type: 'string', description: 'Replacement text; supports $1 capture references in regex mode.' },
        replaceAll: { type: 'boolean', description: 'Replace every occurrence instead of requiring exactly one.' },
        regex: { type: 'boolean', description: 'Treat oldText as a regular expression.' },
        cwd: { type: 'string', description: 'Working directory for resolving path. Default the tool working directory.' },
      },
      required: ['path', 'oldText', 'newText'],
    },
    async execute(args, context) {
      const input = parseArgs<{
        path?: unknown
        oldText?: unknown
        newText?: unknown
        replaceAll?: unknown
        regex?: unknown
        cwd?: unknown
      }>(args, ['path', 'oldText', 'newText', 'replaceAll', 'regex', 'cwd'])
      const path = requireString(input.path, 'path')
      const oldText = requireString(input.oldText, 'oldText')
      const newText = requireString(input.newText, 'newText')
      const replaceAll = input.replaceAll === true
      const useRegex = input.regex === true
      if (!useRegex && oldText === newText) return failure('oldText and newText are identical')

      const file = resolvePath(resolveBase(context.cwd ?? cwd, input), path)
      return mutations.run(file, async () => {
        let text: string
        try {
          text = await fs.readFile(file, 'utf8')
        } catch (error) {
          return failure(`cannot read "${path}": ${message(error)}`)
        }

        let updated: string
        let changes: { index: number; before: string; after: string }[]

        if (useRegex) {
          let matcher: RegExp
          try {
            matcher = new RegExp(oldText, replaceAll ? 'g' : '')
          } catch (error) {
            return failure(`invalid pattern: ${message(error)}`)
          }
          const found = [...text.matchAll(new RegExp(oldText, 'g'))]
          if (found.length === 0) return failure(`pattern "${oldText}" matched 0 times in ${path}`)
          if (found.length > 1 && !replaceAll) {
            return failure(`pattern "${oldText}" matched ${found.length} times in ${path}; set replaceAll or make it more specific`)
          }
          updated = text.replace(matcher, newText)
          changes = found.map(match => ({
            index: match.index ?? 0,
            before: match[0],
            after: expandReplacement(match, newText),
          }))
        } else {
          const count = occurrences(text, oldText)
          if (count === 0) return failure(`oldText was not found in ${path} (0 matches)`)
          if (count > 1 && !replaceAll) {
            return failure(`oldText occurs ${count} times in ${path}; provide unique text or set replaceAll`)
          }
          updated = replaceAll
            ? text.split(oldText).join(newText)
            : text.slice(0, text.indexOf(oldText)) + newText + text.slice(text.indexOf(oldText) + oldText.length)

          changes = []
          let from = 0
          while (true) {
            const index = text.indexOf(oldText, from)
            if (index === -1) break
            changes.push({ index, before: oldText, after: newText })
            from = index + oldText.length
            if (!replaceAll) break
          }
        }

        try {
          await fs.writeFile(file, updated, 'utf8')
        } catch (error) {
          return failure(`cannot write "${path}": ${message(error)}`)
        }

        const count = changes.length
        const header = `Replaced ${count} occurrence(s) in ${path}`
        const diff = buildDiff(text, changes)
        return { content: diff.length > 0 ? `${header}\n\n${diff}` : header }
      })
    },
  }
}

function writeTool(cwd: string, mutations: FileMutationQueue): ToolDefinition {
  return {
    name: 'write',
    description: 'Write a UTF-8 file. Modes: overwrite (default) or append; optionally refuse existing files or keep a backup.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'File path, absolute or relative to cwd.' },
        content: { type: 'string', description: 'Content to write.' },
        mode: { type: 'string', enum: ['overwrite', 'append'], description: 'Write mode. Default "overwrite".' },
        createOnly: { type: 'boolean', description: 'Fail when the file already exists.' },
        backup: { type: 'boolean', description: 'Copy an existing file to "<path>.bak" before writing.' },
        cwd: { type: 'string', description: 'Working directory for resolving path. Default the tool working directory.' },
      },
      required: ['path', 'content'],
    },
    async execute(args, context) {
      const input = parseArgs<{
        path?: unknown
        content?: unknown
        mode?: unknown
        createOnly?: unknown
        backup?: unknown
        cwd?: unknown
      }>(args, ['path', 'content', 'mode', 'createOnly', 'backup', 'cwd'])
      const path = requireString(input.path, 'path')
      const content = requireString(input.content, 'content')
      const mode = optionalString(input.mode, 'mode', 'overwrite')
      if (mode !== 'overwrite' && mode !== 'append') {
        return failure(`unknown mode "${mode}"; use "overwrite" or "append"`)
      }
      const createOnly = input.createOnly === true
      const backup = input.backup === true
      const file = resolvePath(resolveBase(context.cwd ?? cwd, input), path)
      return mutations.run(file, async () => {
        const exists = await fileExists(file)
        if (createOnly && exists) return failure(`"${path}" already exists`)

        let previous = ''
        if (exists) {
          try {
            previous = await fs.readFile(file, 'utf8')
          } catch (error) {
            return failure(`cannot read "${path}": ${message(error)}`)
          }
        }

        try {
          await fs.mkdir(dirname(file), { recursive: true })
          if (backup && exists) await fs.copyFile(file, `${file}.bak`)
          if (mode === 'append') await fs.appendFile(file, content, 'utf8')
          else await fs.writeFile(file, content, 'utf8')
        } catch (error) {
          return failure(`cannot write "${path}": ${message(error)}`)
        }

        const verb = mode === 'append' ? 'Appended' : 'Wrote'
        const suffix = backup && exists ? ` (backup at ${path}.bak)` : ''
        const header = `${verb} ${Buffer.byteLength(content)} bytes to ${path}${suffix}`
        const diff = exists ? diffText(previous, mode === 'append' ? previous + content : content) : ''
        return { content: diff.length > 0 ? `${header}\n\n${diff}` : header }
      })
    },
  }
}

function grepTool(cwd: string, ignoredDirs: Set<string>): ToolDefinition {
  return {
    name: 'grep',
    description: 'Search file contents with a regular expression; supports context lines, invert, count-only, and files-only output.',
    parameters: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'JavaScript regular expression to search for.' },
        path: { type: 'string', description: 'File or directory to search. Default cwd.' },
        cwd: { type: 'string', description: 'Working directory for resolving path. Default the tool working directory.' },
        glob: { type: 'string', description: 'Only search files whose name or path matches this glob, e.g. "*.ts".' },
        ignoreCase: { type: 'boolean', description: 'Match case-insensitively.' },
        invert: { type: 'boolean', description: 'Select non-matching lines.' },
        contextBefore: { type: 'integer', description: 'Lines of leading context per match.' },
        contextAfter: { type: 'integer', description: 'Lines of trailing context per match.' },
        countOnly: { type: 'boolean', description: 'Return per-file match counts instead of lines.' },
        filesOnly: { type: 'boolean', description: 'Return only the paths of matching files.' },
        maxResults: { type: 'integer', description: `Maximum matches. Default ${DEFAULT_MAX_RESULTS}.` },
      },
      required: ['pattern'],
    },
    parallel: true,
    async execute(args, context) {
      const input = parseArgs<{
        pattern?: unknown
        path?: unknown
        cwd?: unknown
        glob?: unknown
        ignoreCase?: unknown
        invert?: unknown
        contextBefore?: unknown
        contextAfter?: unknown
        countOnly?: unknown
        filesOnly?: unknown
        maxResults?: unknown
      }>(args, [
        'pattern', 'path', 'cwd', 'glob', 'ignoreCase', 'invert',
        'contextBefore', 'contextAfter', 'countOnly', 'filesOnly', 'maxResults',
      ])
      const pattern = requireString(input.pattern, 'pattern')
      const base = resolveBase(context.cwd ?? cwd, input)
      const target = resolvePath(base, optionalString(input.path, 'path', '.'))
      const glob = optionalString(input.glob, 'glob', '')
      const maxResults = Math.max(1, optionalInteger(input.maxResults, 'maxResults', DEFAULT_MAX_RESULTS))
      const invert = input.invert === true
      const countOnly = input.countOnly === true
      const filesOnly = input.filesOnly === true
      const contextBefore = Math.max(0, optionalInteger(input.contextBefore, 'contextBefore', 0))
      const contextAfter = Math.max(0, optionalInteger(input.contextAfter, 'contextAfter', 0))

      let regex: RegExp
      try {
        regex = new RegExp(pattern, input.ignoreCase === true ? 'i' : '')
      } catch (error) {
        return failure(`invalid pattern: ${message(error)}`)
      }

      const output: string[] = []
      const matchesGlob = glob ? makeMatcher(glob) : undefined
      let totalMatches = 0

      for await (const file of targetFiles(target, ignoredDirs)) {
        const rel = toPosix(relative(base, file))
        if (matchesGlob && !matchesGlob(rel)) continue
        const stat = await fs.stat(file).catch(() => undefined)
        if (!stat || stat.size > MAX_SCAN_FILE_BYTES) continue

        let text: string
        try {
          text = await fs.readFile(file, 'utf8')
        } catch {
          continue
        }
        if (text.includes('\u0000')) continue

        const lines = text.split('\n')
        const matched = new Set<number>()
        for (let index = 0; index < lines.length; index++) {
          const hit = regex.test(lines[index])
          if (invert ? !hit : hit) matched.add(index)
        }
        if (matched.size === 0) continue

        totalMatches += matched.size
        if (filesOnly) {
          output.push(rel)
        } else if (countOnly) {
          output.push(`${rel}:${matched.size}`)
        } else {
          const selected = new Set<number>()
          for (const index of matched) {
            for (let line = Math.max(0, index - contextBefore); line <= Math.min(lines.length - 1, index + contextAfter); line++) {
              selected.add(line)
            }
          }
          for (const index of [...selected].sort((a, b) => a - b)) {
            output.push(matched.has(index) ? `${rel}:${index + 1}: ${lines[index]}` : `${rel}-${index + 1}- ${lines[index]}`)
          }
        }
        if (totalMatches >= maxResults) break
      }

      return { content: output.length > 0 ? limitOutput(output.join('\n'), 'grep output') : 'No matches found' }
    },
  }
}

function findTool(cwd: string, ignoredDirs: Set<string>): ToolDefinition {
  return {
    name: 'find',
    description: 'Find files or directories whose path matches a glob pattern, e.g. "**/*.ts". Returns matches in sorted order with a total.',
    parameters: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'Glob pattern to match, e.g. "**/*.ts".' },
        path: { type: 'string', description: 'Directory to search. Default cwd.' },
        type: { type: 'string', enum: ['f', 'd'], description: 'Only files (f) or directories (d). Default both.' },
        maxResults: { type: 'integer', description: `Maximum paths to return. Default ${DEFAULT_MAX_RESULTS}.` },
        cwd: { type: 'string', description: 'Working directory for resolving path. Default the tool working directory.' },
      },
      required: ['pattern'],
    },
    parallel: true,
    async execute(args, context) {
      const input = parseArgs<{ pattern?: unknown; path?: unknown; type?: unknown; maxResults?: unknown; cwd?: unknown }>(
        args,
        ['pattern', 'path', 'type', 'maxResults', 'cwd'],
      )
      const pattern = requireString(input.pattern, 'pattern')
      const base = resolveBase(context.cwd ?? cwd, input)
      const root = resolvePath(base, optionalString(input.path, 'path', '.'))
      const type = optionalString(input.type, 'type', '')
      if (type !== '' && type !== 'f' && type !== 'd') return failure(`unknown type "${type}"; use "f" or "d"`)
      const maxResults = Math.max(1, optionalInteger(input.maxResults, 'maxResults', DEFAULT_MAX_RESULTS))
      const matchesGlob = makeMatcher(pattern)

      const matches: string[] = []
      let total = 0
      for await (const entry of walkEntries(root, ignoredDirs, true)) {
        if (type === 'f' && entry.type !== 'file') continue
        if (type === 'd' && entry.type !== 'dir') continue
        const rel = toPosix(relative(base, entry.path))
        if (!matchesGlob(rel)) continue
        total += 1
        if (matches.length < maxResults) matches.push(rel)
        if (total >= MAX_FIND_SCAN) break
      }

      if (matches.length === 0) return { content: 'No files found' }
      const suffix = total > matches.length ? `\n[showing ${matches.length} of ${total}${total >= MAX_FIND_SCAN ? '+' : ''}]` : ''
      return { content: limitOutput(matches.join('\n') + suffix, 'find output') }
    },
  }
}

function lsTool(cwd: string, ignoredDirs: Set<string>): ToolDefinition {
  return {
    name: 'ls',
    description: 'List directory entries with permissions, human-readable size, and mtime. Supports recursion, hidden files, sorting, and a cap.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Directory path. Default cwd.' },
        cwd: { type: 'string', description: 'Working directory for resolving path. Default the tool working directory.' },
        recursive: { type: 'boolean', description: 'List nested entries with paths relative to the directory.' },
        all: { type: 'boolean', description: 'Include dotfiles and dot-directories.' },
        sort: { type: 'string', enum: ['name', 'size', 'time', 'type'], description: 'Sort order. Default "name".' },
        maxResults: { type: 'integer', description: `Maximum entries. Default ${DEFAULT_LIST_RESULTS}.` },
      },
      required: [],
    },
    parallel: true,
    async execute(args, context) {
      const input = parseArgs<{
        path?: unknown
        cwd?: unknown
        recursive?: unknown
        all?: unknown
        sort?: unknown
        maxResults?: unknown
      }>(args, ['path', 'cwd', 'recursive', 'all', 'sort', 'maxResults'])
      const path = optionalString(input.path, 'path', '.')
      const dir = resolvePath(resolveBase(context.cwd ?? cwd, input), path)
      const recursive = input.recursive === true
      const includeHidden = input.all === true
      const sort = optionalString(input.sort, 'sort', 'name')
      if (!['name', 'size', 'time', 'type'].includes(sort)) {
        return failure(`unknown sort "${sort}"; use "name", "size", "time", or "type"`)
      }
      const maxResults = Math.max(1, optionalInteger(input.maxResults, 'maxResults', DEFAULT_LIST_RESULTS))

      const stat = await fs.stat(dir).catch(() => undefined)
      if (!stat) return failure(`cannot list "${path}": no such directory`)
      if (!stat.isDirectory()) return failure(`cannot list "${path}": it is not a directory`)

      let entries: ListEntry[]
      if (recursive) {
        entries = []
        for await (const entry of walkEntries(dir, ignoredDirs, includeHidden)) {
          entries.push(await describe(entry.path, toPosix(relative(dir, entry.path))))
        }
      } else {
        const dirents = await fs.readdir(dir, { withFileTypes: true })
        dirents.sort((a, b) => a.name.localeCompare(b.name))
        entries = []
        for (const dirent of dirents) {
          if (!includeHidden && dirent.name.startsWith('.')) continue
          entries.push(await describe(join(dir, dirent.name), dirent.name))
        }
      }

      entries.sort((a, b) => compareEntries(a, b, sort))
      const total = entries.length
      const shown = entries.slice(0, maxResults)
      const lines = shown.map(entry => {
        const kind = entry.type === 'dir' ? 'd' : entry.type === 'link' ? 'l' : '-'
        const name = entry.rel + (entry.type === 'dir' ? '/' : '')
        return `${kind}${formatMode(entry.mode)} ${humanSize(entry.size).padStart(6)} ${formatDate(entry.mtime)} ${name}`
      })
      if (lines.length === 0) return { content: `${path} is empty` }
      if (total > shown.length) lines.push(`[showing ${shown.length} of ${total}]`)
      return { content: limitOutput(lines.join('\n'), 'ls output') }
    },
  }
}

/** Recursively yield entries under `root`, sorted by name. */
async function* walkEntries(root: string, ignoredDirs: Set<string>, includeHidden: boolean): AsyncGenerator<WalkEntry> {
  let entries
  try {
    entries = await fs.readdir(root, { withFileTypes: true })
  } catch {
    return
  }
  entries.sort((a, b) => a.name.localeCompare(b.name))
  for (const entry of entries) {
    if (!includeHidden && entry.name.startsWith('.')) continue
    const full = join(root, entry.name)
    if (entry.isDirectory()) {
      if (ignoredDirs.has(entry.name)) continue
      yield { path: full, type: 'dir' }
      yield* walkEntries(full, ignoredDirs, includeHidden)
    } else if (entry.isFile()) {
      yield { path: full, type: 'file' }
    }
  }
}

/** Yield `target` when it is a file, or walk it when it is a directory. */
async function* targetFiles(target: string, ignoredDirs: Set<string>): AsyncGenerator<string> {
  const stat = await fs.stat(target).catch(() => undefined)
  if (!stat) return
  if (stat.isDirectory()) {
    for await (const entry of walkEntries(target, ignoredDirs, true)) {
      if (entry.type === 'file') yield entry.path
    }
  } else if (stat.isFile()) {
    yield target
  }
}

async function describe(full: string, rel: string): Promise<ListEntry> {
  const stat = await fs.lstat(full).catch(() => undefined)
  return {
    rel,
    name: basename(full),
    type: stat?.isDirectory() ? 'dir' : stat?.isSymbolicLink() ? 'link' : 'file',
    size: stat?.size ?? 0,
    mtime: stat?.mtimeMs ?? 0,
    mode: stat?.mode ?? 0,
  }
}

function compareEntries(a: ListEntry, b: ListEntry, sort: string): number {
  if (sort === 'size') return b.size - a.size || a.name.localeCompare(b.name)
  if (sort === 'time') return b.mtime - a.mtime || a.name.localeCompare(b.name)
  return typeRank(a) - typeRank(b) || a.rel.localeCompare(b.rel)
}

function typeRank(entry: ListEntry): number {
  return entry.type === 'dir' ? 0 : entry.type === 'link' ? 1 : 2
}

function formatZonedIso(date: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    hour12: false,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(date)
  const get = (type: string) => parts.find(part => part.type === type)?.value ?? '00'
  const zone = new Intl.DateTimeFormat('en-US', { timeZone, timeZoneName: 'longOffset' })
    .formatToParts(date)
    .find(part => part.type === 'timeZoneName')?.value ?? 'GMT'
  const offset = zone === 'GMT' || zone === 'UTC' ? '+00:00' : zone.replace('GMT', '')
  return `${get('year')}-${get('month')}-${get('day')}T${get('hour')}:${get('minute')}:${get('second')}${offset}`
}

function buildDiff(text: string, changes: { index: number; before: string; after: string }[]): string {
  return changes.map(change => {
    const removed = change.before.split('\n').map(line => `- ${line}`).join('\n')
    const added = change.after.split('\n').map(line => `+ ${line}`).join('\n')
    return `@@ line ${lineNumberAt(text, change.index)} @@\n${removed}\n${added}`
  }).join('\n')
}

/** Produce a compact line diff between two texts, with a little context. */
function diffText(before: string, after: string): string {
  if (before === after) return ''
  const a = before.split('\n')
  const b = after.split('\n')

  let start = 0
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1
  let endA = a.length
  let endB = b.length
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA -= 1
    endB -= 1
  }

  const context = 2
  const lines: string[] = []
  for (const line of a.slice(Math.max(0, start - context), start)) lines.push(`  ${line}`)
  lines.push(...diffSegment(a.slice(start, endA), b.slice(start, endB)))
  for (const line of a.slice(endA, Math.min(a.length, endA + context))) lines.push(`  ${line}`)
  return lines.join('\n')
}

/** LCS line diff; falls back to a summary when the changed blocks are huge. */
function diffSegment(a: string[], b: string[]): string[] {
  if (a.length * b.length > 4_000_000) {
    return [`- [${a.length} line(s) removed]`, `+ [${b.length} line(s) added]`]
  }
  const dp: number[][] = Array.from({ length: a.length + 1 }, () => new Array(b.length + 1).fill(0))
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1])
    }
  }
  const out: string[] = []
  let i = 0
  let j = 0
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      out.push(`  ${a[i]}`)
      i += 1
      j += 1
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      out.push(`- ${a[i]}`)
      i += 1
    } else {
      out.push(`+ ${b[j]}`)
      j += 1
    }
  }
  while (i < a.length) {
    out.push(`- ${a[i]}`)
    i += 1
  }
  while (j < b.length) {
    out.push(`+ ${b[j]}`)
    j += 1
  }
  return out
}

function lineNumberAt(text: string, index: number): number {
  let line = 1
  for (let cursor = 0; cursor < index; cursor++) {
    if (text[cursor] === '\n') line += 1
  }
  return line
}

function expandReplacement(match: RegExpMatchArray, replacement: string): string {
  return replacement.replace(/\$(\$|&|\d{1,2})/g, (_token, group: string) => {
    if (group === '$') return '$'
    if (group === '&') return match[0]
    return match[Number(group)] ?? ''
  })
}

/** Compile a glob into a path matcher; slash-free globs match the basename. */
function makeMatcher(glob: string): (path: string) => boolean {
  const regex = globToRegExp(glob)
  const hasSlash = glob.includes('/')
  return path => regex.test(hasSlash ? path : basename(path))
}

/** Compile a minimal glob (`*`, `**`, `?`, `{a,b}`) into an anchored regex. */
export function globToRegExp(glob: string): RegExp {
  let source = ''
  for (let index = 0; index < glob.length; index++) {
    const char = glob[index]
    if (char === '*') {
      if (glob[index + 1] === '*') {
        if (glob[index + 2] === '/') {
          source += '(?:.*/)?'
          index += 2
        } else {
          source += '.*'
          index += 1
        }
      } else {
        source += '[^/]*'
      }
    } else if (char === '?') {
      source += '[^/]'
    } else if (char === '{') {
      const end = glob.indexOf('}', index)
      if (end === -1) {
        source += '\\{'
      } else {
        const options = glob.slice(index + 1, end).split(',').map(escapeRegExp)
        source += `(?:${options.join('|')})`
        index = end
      }
    } else {
      source += escapeRegExp(char)
    }
  }
  return new RegExp(`^${source}$`)
}

function killProcessTree(child: ReturnType<typeof spawn>): void {
  const pid = child.pid
  if (!pid) return
  if (process.platform === 'win32') {
    try {
      spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true })
    } catch {
      try { child.kill('SIGKILL') } catch {}
    }
    return
  }
  try {
    process.kill(-pid, 'SIGKILL')
  } catch {
    try { child.kill('SIGKILL') } catch {}
  }
}

function runShell(command: string, options: ShellOptions): Promise<ShellResult> {
  return new Promise(resolve => {
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(command, {
        cwd: options.cwd,
        env: options.env,
        shell: true,
        windowsHide: true,
        // POSIX: make the shell a process-group leader so timeout/abort can
        // terminate its children too. Windows uses taskkill /T below.
        detached: process.platform !== 'win32',
      })
    } catch (error) {
      resolve({ code: null, signal: null, error: error as Error, timedOut: false })
      return
    }

    let settled = false
    let timedOut = false
    let spawnError: Error | undefined

    const finish = (code: number | null, signal: string | null) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      options.signal.removeEventListener('abort', onAbort)
      resolve({ code, signal, ...spawnError ? { error: spawnError } : {}, timedOut })
    }

    const timer = setTimeout(() => {
      timedOut = true
      killProcessTree(child)
    }, options.timeout)

    const onAbort = () => killProcessTree(child)
    if (options.signal.aborted) onAbort()
    else options.signal.addEventListener('abort', onAbort, { once: true })

    // Stream each pipe into its own bounded accumulator as data arrives.
    child.stdout?.on('data', (chunk: Buffer) => options.stdout.append(chunk))
    child.stderr?.on('data', (chunk: Buffer) => options.stderr.append(chunk))
    child.on('error', (error: Error) => {
      spawnError = error
    })
    child.on('close', (code, signal) => finish(code, signal))

    if (child.stdin) {
      // A command that exits without reading stdin would otherwise raise EPIPE.
      child.stdin.on('error', () => {})
      child.stdin.end(options.stdin ?? '')
    }
  })
}

function resolvePath(cwd: string, path: string): string {
  return isAbsolute(path) ? path : resolve(cwd, path)
}

/** Resolve a per-call `cwd` argument against the configured working directory. */
function resolveBase(cwd: string, input: { cwd?: unknown }): string {
  if (input.cwd === undefined || input.cwd === null) return cwd
  return resolvePath(cwd, requireString(input.cwd, 'cwd'))
}

function toPosix(path: string): string {
  return sep === '/' ? path : path.split(sep).join('/')
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await fs.access(path)
    return true
  } catch {
    return false
  }
}

function occurrences(text: string, search: string): number {
  if (search.length === 0) return 0
  let count = 0
  let index = 0
  while ((index = text.indexOf(search, index)) !== -1) {
    count += 1
    index += search.length
  }
  return count
}

function formatMode(mode: number): string {
  const perms = 'rwxrwxrwx'
  let out = ''
  for (let bit = 0; bit < 9; bit++) {
    out += (mode >> (8 - bit)) & 1 ? perms[bit] : '-'
  }
  return out
}

function humanSize(bytes: number): string {
  const units = ['B', 'K', 'M', 'G', 'T']
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  return unit === 0 ? `${bytes}B` : `${value.toFixed(1)}${units[unit]}`
}

function formatDate(timestamp: number): string {
  const date = new Date(timestamp)
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/** Validate the tool argument object and reject keys the tool does not accept. */
function parseArgs<T extends object>(args: unknown, allowed: readonly string[]): T {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) {
    throw new Error(`arguments must be an object; expected keys: ${allowed.join(', ') || '(none)'}`)
  }
  const unknown = Object.keys(args).filter(key => !allowed.includes(key))
  if (unknown.length > 0) {
    throw new Error(`unknown parameter(s): ${unknown.join(', ')}; expected keys: ${allowed.join(', ') || '(none)'}`)
  }
  return args as T
}

function requireString(value: unknown, name: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`"${name}" must be a non-empty string`)
  }
  return value
}

function optionalString(value: unknown, name: string, fallback: string): string {
  if (value === undefined || value === null) return fallback
  if (typeof value !== 'string') throw new Error(`"${name}" must be a string`)
  return value
}

/** Merge an `env` argument over `process.env`, coercing values to strings. */
function optionalEnv(value: unknown, name: string): NodeJS.ProcessEnv | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'object' || Array.isArray(value)) throw new Error(`"${name}" must be an object`)
  const env: NodeJS.ProcessEnv = { ...process.env }
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (item === undefined || item === null) continue
    env[key] = String(item)
  }
  return env
}

function optionalInteger(value: unknown, name: string, fallback: number): number {
  if (value === undefined || value === null) return fallback
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(`"${name}" must be a number`)
  return Math.floor(value)
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function failure(content: string): ToolResult {
  return { content: `Error: ${content}`, isError: true }
}

/** Cap one text tool result with head truncation and an actionable notice. */
function limitOutput(content: string, label: string): string {
  const truncation = truncateHead(content, { maxLines: Number.MAX_SAFE_INTEGER })
  if (!truncation.truncated) return content
  return `${truncation.content}\n\n[${label} truncated at ${formatSize(truncation.maxBytes)}; narrow the search or use read with offset/limit]`
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export default builtinTools
