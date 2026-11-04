import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from 'cordis'
import {
  ToolsService,
  builtinTools,
  createBuiltinTools,
  globToRegExp,
  type BuiltinToolsConfig,
  type ToolResult,
} from '../src/index.js'

const dirs: string[] = []

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'agent-tools-'))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

async function setup(cwd: string, config: BuiltinToolsConfig = {}): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(ToolsService)
  await ctx.plugin(builtinTools, { cwd, ...config })
  return ctx
}

function call(ctx: Context, name: string, args: unknown, cwd?: string): Promise<ToolResult> {
  return ctx.tools.execute(
    { type: 'tool-call', id: 'call-1', name, arguments: JSON.stringify(args) },
    { agent: undefined as never, signal: new AbortController().signal, callId: 'call-1', ...cwd === undefined ? {} : { cwd } },
  )
}

describe('builtin tools', () => {
  it('registers get_time, read, bash, edit, write, grep, find, and ls', async () => {
    const ctx = await setup(tempDir())
    expect(ctx.tools.list().map(tool => tool.name)).toEqual([
      'get_time', 'read', 'bash', 'edit', 'write', 'grep', 'find', 'ls',
    ])
    await ctx.fiber.dispose()
  })

  it('rejects unknown parameters', async () => {
    const ctx = await setup(tempDir())
    const result = await call(ctx, 'ls', { bogusParam: 1 })
    expect(result.isError).toBe(true)
    expect(result.content).toContain('unknown parameter')
    expect(result.content).toContain('bogusParam')
    await ctx.fiber.dispose()
  })

  it('returns the current time in ISO and epoch form', async () => {
    const ctx = await setup(tempDir(), {})
    const epoch = await call(ctx, 'get_time', { format: 'epoch' })
    expect(epoch.content).toMatch(/^\d+$/)

    const shanghai = await call(ctx, 'get_time', { timezone: 'Asia/Shanghai' })
    expect(shanghai.content).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+08:00$/)

    const bad = await call(ctx, 'get_time', { timezone: 'Not/AZone' })
    expect(bad.isError).toBe(true)
    await ctx.fiber.dispose()
  })

  it('reads a file with line numbers, offset, and limit', async () => {
    const dir = tempDir()
    writeFileSync(join(dir, 'a.txt'), 'one\ntwo\nthree\n')
    const ctx = await setup(dir)

    const full = await call(ctx, 'read', { path: 'a.txt' })
    expect(full.isError).toBeFalsy()
    expect(full.content).toBe('1| one\n2| two\n3| three')

    const slice = await call(ctx, 'read', { path: 'a.txt', offset: 2, limit: 1 })
    expect(slice.content.split('\n')[0]).toBe('2| two')
    expect(slice.content).toContain('[showing lines 2-2 of 3')
    await ctx.fiber.dispose()
  })

  it('rejects directories, binaries, and oversized files', async () => {
    const dir = tempDir()
    mkdirSync(join(dir, 'sub'))
    writeFileSync(join(dir, 'bin'), Buffer.from([0x61, 0x00, 0x62]))
    writeFileSync(join(dir, 'big.txt'), 'x'.repeat(64))
    const ctx = await setup(dir, { maxReadFileBytes: 16 })

    expect((await call(ctx, 'read', { path: '.' })).isError).toBe(true)
    expect((await call(ctx, 'read', { path: 'bin' })).content).toContain('binary')
    expect((await call(ctx, 'read', { path: 'big.txt' })).isError).toBe(true)
    await ctx.fiber.dispose()
  })

  it('reports a missing read instead of throwing', async () => {
    const ctx = await setup(tempDir())
    const result = await call(ctx, 'read', { path: 'nope.txt' })
    expect(result.isError).toBe(true)
    expect(result.content).toContain('cannot read')
    await ctx.fiber.dispose()
  })

  it('writes then edits a file, creating parent directories', async () => {
    const dir = tempDir()
    const ctx = await setup(dir)

    const written = await call(ctx, 'write', { path: 'nested/b.txt', content: 'hello world' })
    expect(written.isError).toBeFalsy()
    expect(readFileSync(join(dir, 'nested/b.txt'), 'utf8')).toBe('hello world')

    const edited = await call(ctx, 'edit', { path: 'nested/b.txt', oldText: 'world', newText: 'cordis' })
    expect(edited.isError).toBeFalsy()
    expect(edited.content).toContain('- world')
    expect(edited.content).toContain('+ cordis')
    expect(readFileSync(join(dir, 'nested/b.txt'), 'utf8')).toBe('hello cordis')
    await ctx.fiber.dispose()
  })

  it('supports append, createOnly, and backup writes', async () => {
    const dir = tempDir()
    const ctx = await setup(dir)

    await call(ctx, 'write', { path: 'a.txt', content: 'first' })
    await call(ctx, 'write', { path: 'a.txt', content: '-more', mode: 'append' })
    expect(readFileSync(join(dir, 'a.txt'), 'utf8')).toBe('first-more')

    const refused = await call(ctx, 'write', { path: 'a.txt', content: 'x', createOnly: true })
    expect(refused.isError).toBe(true)

    await call(ctx, 'write', { path: 'a.txt', content: 'new', backup: true })
    expect(readFileSync(join(dir, 'a.txt'), 'utf8')).toBe('new')
    expect(readFileSync(join(dir, 'a.txt.bak'), 'utf8')).toBe('first-more')
    await ctx.fiber.dispose()
  })

  it('returns a diff when overwriting a file', async () => {
    const dir = tempDir()
    writeFileSync(join(dir, 'a.txt'), 'line one\nline two\n')
    const ctx = await setup(dir)

    const result = await call(ctx, 'write', { path: 'a.txt', content: 'line one\nline three\n' })
    expect(result.isError).toBeFalsy()
    expect(result.content).toContain('- line two')
    expect(result.content).toContain('+ line three')
    await ctx.fiber.dispose()
  })

  it('requires a unique edit match unless replaceAll is set', async () => {
    const dir = tempDir()
    writeFileSync(join(dir, 'a.txt'), 'x\nx\n')
    const ctx = await setup(dir)

    const ambiguous = await call(ctx, 'edit', { path: 'a.txt', oldText: 'x', newText: 'y' })
    expect(ambiguous.isError).toBe(true)
    expect(ambiguous.content).toContain('occurs 2 times')

    const replaced = await call(ctx, 'edit', { path: 'a.txt', oldText: 'x', newText: 'y', replaceAll: true })
    expect(replaced.isError).toBeFalsy()
    expect(readFileSync(join(dir, 'a.txt'), 'utf8')).toBe('y\ny\n')

    const missing = await call(ctx, 'edit', { path: 'a.txt', oldText: 'z', newText: 'w' })
    expect(missing.isError).toBe(true)
    expect(missing.content).toContain('0 matches')
    await ctx.fiber.dispose()
  })

  it('edits with a regular expression and expands captures', async () => {
    const dir = tempDir()
    writeFileSync(join(dir, 'a.txt'), 'hello world\n')
    const ctx = await setup(dir)

    const result = await call(ctx, 'edit', { path: 'a.txt', oldText: 'h(\\w+)', newText: 'H$1', regex: true })
    expect(result.isError).toBeFalsy()
    expect(readFileSync(join(dir, 'a.txt'), 'utf8')).toBe('Hello world\n')
    await ctx.fiber.dispose()
  })

  it('runs a shell command and exposes exitCode, stdout, and stderr', async () => {
    const dir = tempDir()
    const ctx = await setup(dir)

    const result = await call(ctx, 'bash', { command: 'echo hello' })
    expect(result.isError).toBeFalsy()
    expect(result.content).toContain('exitCode: 0')
    expect(result.content).toContain('stdout:\nhello')

    const failed = await call(ctx, 'bash', { command: 'echo oops >&2; exit 3' })
    expect(failed.isError).toBe(true)
    expect(failed.content).toContain('exitCode: 3')
    expect(failed.content).toContain('stderr:\noops')

    const pwd = await call(ctx, 'bash', { command: 'pwd', cwd: '.' })
    expect(pwd.content).toContain(dir)
    await ctx.fiber.dispose()
  })

  it('tail-truncates large bash output and spills the full output to a temp file', async () => {
    const dir = tempDir()
    const ctx = await setup(dir, { bashMaxOutputLines: 5 })

    const result = await call(ctx, 'bash', { command: 'seq 1 100' })
    expect(result.isError).toBeFalsy()
    expect(result.content).toContain('stdout:')
    expect(result.content).toContain('[Showing lines 96-100 of 100')

    const match = /Full output: (.+?)\]/.exec(result.content)
    expect(match).not.toBeNull()
    const path = match![1]
    const full = readFileSync(path, 'utf8')
    expect(full.startsWith('1\n2\n')).toBe(true)
    expect(full.trimEnd().endsWith('100')).toBe(true)
    rmSync(path, { force: true })
    await ctx.fiber.dispose()
  })

  it('times out and kills the whole process group', async () => {
    if (process.platform === 'win32') return
    const dir = tempDir()
    const marker = join(dir, 'late.txt')
    const ctx = await setup(dir)

    const result = await call(ctx, 'bash', {
      command: `sh -c 'sleep 0.6; echo late > "${marker}"' & wait`,
      timeout: 60,
    })
    expect(result.content).toContain('timedOut: after 60ms')
    await new Promise(resolve => setTimeout(resolve, 900))
    expect(existsSync(marker)).toBe(false)
    await ctx.fiber.dispose()
  })

  it('bounds a multi-megabyte bash output and spills the full stream', async () => {
    const dir = tempDir()
    const ctx = await setup(dir, { bashMaxOutputBytes: 4096, bashMaxOutputLines: 20 })

    const result = await call(ctx, 'bash', { command: 'seq 1 200000' })
    expect(result.isError).toBeFalsy()
    expect(result.content).toContain('[Showing lines 199981-200000 of 200000')
    const match = /Full output: (.+?)\]/.exec(result.content)
    expect(match).not.toBeNull()
    const full = readFileSync(match![1]!, 'utf8')
    expect(full.length).toBeGreaterThan(1_000_000)
    rmSync(match![1]!, { force: true })
    await ctx.fiber.dispose()
  })

  it('passes stdin and env to bash', async () => {
    const dir = tempDir()
    const ctx = await setup(dir)

    const piped = await call(ctx, 'bash', { command: 'cat', stdin: 'hello stdin' })
    expect(piped.content).toContain('hello stdin')

    const injected = await call(ctx, 'bash', { command: 'echo $GREETING', env: { GREETING: 'hi' } })
    expect(injected.content).toContain('stdout:\nhi')
    await ctx.fiber.dispose()
  })

  it('honours an agent-level cwd from the tool context', async () => {
    const dir = tempDir()
    mkdirSync(join(dir, 'worktree'))
    writeFileSync(join(dir, 'worktree', 'a.txt'), 'isolated\n')
    const ctx = await setup(dir)
    const worktree = join(dir, 'worktree')

    expect((await call(ctx, 'read', { path: 'a.txt' }, worktree)).content).toBe('1| isolated')
    expect((await call(ctx, 'bash', { command: 'pwd' }, worktree)).content).toContain(worktree)
    await call(ctx, 'write', { path: 'b.txt', content: 'new' }, worktree)
    expect(readFileSync(join(worktree, 'b.txt'), 'utf8')).toBe('new')
    await ctx.fiber.dispose()
  })

  it('resolves file-tool paths against an explicit cwd', async () => {
    const dir = tempDir()
    mkdirSync(join(dir, 'sub'))
    writeFileSync(join(dir, 'sub', 'a.txt'), 'inside\n')
    const ctx = await setup(dir)

    const read = await call(ctx, 'read', { cwd: 'sub', path: 'a.txt' })
    expect(read.content).toBe('1| inside')

    const written = await call(ctx, 'write', { cwd: 'sub', path: 'b.txt', content: 'new' })
    expect(written.isError).toBeFalsy()
    expect(readFileSync(join(dir, 'sub', 'b.txt'), 'utf8')).toBe('new')

    const edited = await call(ctx, 'edit', { cwd: 'sub', path: 'b.txt', oldText: 'new', newText: 'next' })
    expect(edited.isError).toBeFalsy()
    expect(readFileSync(join(dir, 'sub', 'b.txt'), 'utf8')).toBe('next')

    const listed = await call(ctx, 'ls', { cwd: 'sub' })
    expect(listed.content).toContain('a.txt')

    const found = await call(ctx, 'find', { cwd: 'sub', pattern: '**/*.txt' })
    expect(found.content).toContain('a.txt')

    const grepped = await call(ctx, 'grep', { cwd: 'sub', pattern: 'inside' })
    expect(grepped.content).toBe('a.txt:1: inside')
    await ctx.fiber.dispose()
  })

  it('greps matching lines and honors the file glob', async () => {
    const dir = tempDir()
    mkdirSync(join(dir, 'src'))
    writeFileSync(join(dir, 'src/a.ts'), 'const x = 1\nconst y = 2\n')
    writeFileSync(join(dir, 'b.md'), 'const x = 3\n')
    const ctx = await setup(dir)

    const result = await call(ctx, 'grep', { pattern: 'const x', glob: '*.ts' })
    expect(result.isError).toBeFalsy()
    expect(result.content).toBe('src/a.ts:1: const x = 1')

    const counts = await call(ctx, 'grep', { pattern: 'const', countOnly: true })
    expect(counts.content).toContain('src/a.ts:2')
    expect(counts.content).toContain('b.md:1')

    const files = await call(ctx, 'grep', { pattern: 'const y', filesOnly: true })
    expect(files.content).toBe('src/a.ts')
    await ctx.fiber.dispose()
  })

  it('greps with context and invert', async () => {
    const dir = tempDir()
    writeFileSync(join(dir, 'a.txt'), 'alpha\nbeta\ngamma\ndelta\n')
    const ctx = await setup(dir)

    const context = await call(ctx, 'grep', { pattern: 'gamma', contextBefore: 1, contextAfter: 1 })
    expect(context.content).toContain('a.txt:3: gamma')
    expect(context.content).toContain('a.txt-2- beta')
    expect(context.content).toContain('a.txt-4- delta')

    const inverted = await call(ctx, 'grep', { pattern: 'beta', invert: true })
    expect(inverted.content).not.toContain('beta')
    expect(inverted.content).toContain('alpha')
    await ctx.fiber.dispose()
  })

  it('finds files and directories by glob with a total', async () => {
    const dir = tempDir()
    mkdirSync(join(dir, 'src'))
    writeFileSync(join(dir, 'src/a.ts'), '')
    writeFileSync(join(dir, 'b.md'), '')
    const ctx = await setup(dir)

    const files = await call(ctx, 'find', { pattern: '**/*.ts' })
    expect(files.isError).toBeFalsy()
    expect(files.content).toBe('src/a.ts')

    const dirs = await call(ctx, 'find', { pattern: '**', type: 'd' })
    expect(dirs.content).toContain('src')
    expect(dirs.content).not.toContain('a.ts')

    const capped = await call(ctx, 'find', { pattern: '**', maxResults: 1 })
    expect(capped.content).toContain('[showing 1 of 3]')
    await ctx.fiber.dispose()
  })

  it('lists directory entries with permissions, sizes, and options', async () => {
    const dir = tempDir()
    mkdirSync(join(dir, 'src'))
    writeFileSync(join(dir, 'a.txt'), 'hello')
    writeFileSync(join(dir, '.hidden'), 'x')
    const ctx = await setup(dir)

    const plain = await call(ctx, 'ls', {})
    expect(plain.isError).toBeFalsy()
    expect(plain.content.split('\n')[0]).toContain('src/')
    expect(plain.content).toContain('a.txt')
    expect(plain.content).not.toContain('.hidden')
    expect(plain.content.split('\n')[0]).toMatch(/^d[rwx-]{9} /)

    const all = await call(ctx, 'ls', { all: true })
    expect(all.content).toContain('.hidden')

    const recursive = await call(ctx, 'ls', { recursive: true, path: '.' })
    expect(recursive.content).toContain('src/')
    await ctx.fiber.dispose()
  })

  it('compiles glob patterns', () => {
    expect(globToRegExp('**/*.ts').test('src/a.ts')).toBe(true)
    expect(globToRegExp('**/*.ts').test('a.ts')).toBe(true)
    expect(globToRegExp('*.ts').test('a.ts')).toBe(true)
    expect(globToRegExp('a.{ts,js}').test('a.js')).toBe(true)
  })

  it('returns the raw definitions from createBuiltinTools', () => {
    const tools = createBuiltinTools({ cwd: tempDir() })
    expect(tools.map(tool => tool.name)).toEqual(['get_time', 'read', 'bash', 'edit', 'write', 'grep', 'find', 'ls'])
    expect(tools.find(tool => tool.name === 'read')?.parallel).toBe(true)
  })
})
