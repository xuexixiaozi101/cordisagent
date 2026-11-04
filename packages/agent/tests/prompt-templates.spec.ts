import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { expandPromptTemplate, loadPromptTemplates, splitArguments } from '../src/index.js'

const dirs: string[] = []

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'agent-prompts-'))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('prompt templates', () => {
  it('loads markdown files and frontmatter', () => {
    const dir = tempDir()
    writeFileSync(join(dir, 'review.md'), '---\ndescription: Review changes\nargument-hint: "[focus]"\n---\nReview $1 with focus ${2:-correctness}.')
    writeFileSync(join(dir, 'empty.md'), '---\ndescription: empty\n---\n')
    const templates = loadPromptTemplates(dir)
    expect(templates).toHaveLength(1)
    expect(templates[0].name).toBe('review')
    expect(templates[0].description).toBe('Review changes')
    expect(templates[0].argumentHint).toBe('[focus]')
    expect(expandPromptTemplate(templates[0], 'src "API compat"')).toBe('Review src with focus API compat.')
  })

  it('splits quoted arguments and expands aggregates', () => {
    expect(splitArguments('a "b c" \'d e\'')).toEqual(['a', 'b c', 'd e'])
    const template = { name: 't', description: '', body: '$@ | ${@:2} | ${@:2:1}', source: '' }
    expect(expandPromptTemplate(template, 'a b c')).toBe('a b c | b c | b')
  })
})
