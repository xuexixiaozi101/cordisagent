import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { applyCompletion } from '../examples/ui/commands.js'
import { fileCompletionState, scanFiles } from '../examples/ui/files.js'

const dirs: string[] = []

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'agent-files-'))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('file completion', () => {
  it('scans files while ignoring generated directories', () => {
    const dir = tempDir()
    mkdirSync(join(dir, 'src'))
    mkdirSync(join(dir, 'node_modules'))
    writeFileSync(join(dir, 'src', 'agent.ts'), '')
    writeFileSync(join(dir, 'node_modules', 'x.js'), '')
    expect(scanFiles(dir)).toEqual(['src/agent.ts'])
  })

  it('opens and applies an @path completion', () => {
    const files = ['src/agent.ts', 'src/agent-session.ts', 'README.md']
    const state = fileCompletionState('open @src/ag', 'open @src/ag'.length, files)
    expect(state?.phase).toBe('file')
    expect(state?.items[0].value).toBe('@src/agent.ts')
    const applied = applyCompletion('open @src/ag', 'open @src/ag'.length, state!, state!.items[0])
    expect(applied.text).toBe('open @src/agent.ts ')
    expect(fileCompletionState('mail foo@bar', 12, files)).toBeUndefined()
  })
})
