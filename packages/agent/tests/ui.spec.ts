import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from 'cordis'
import {
  createAssistantMessage,
  createUserMessage,
  Session,
} from '../src/index.js'
import {
  applyCompletion,
  COMMANDS,
  completionState,
} from '../examples/ui/commands.ts'
import { Editor } from '../examples/ui/editor.ts'
import { fuzzyFilter, rankCommands } from '../examples/ui/fuzzy.ts'
import {
  formatToolArgs,
  previewFromEvents,
  renderPreview,
  renderTranscript,
  transcriptFromSession,
} from '../examples/ui/session-view.ts'
import { visibleWidth } from '../examples/ui/ansi.ts'
import { ScriptedAdapter, mountServices, text } from './helpers.js'

const dirs: string[] = []

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'agent-ui-'))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('slash command palette', () => {
  it('ranks prefix matches before fuzzy matches', () => {
    const ranked = rankCommands(COMMANDS, 'res')
    expect(ranked[0].name).toBe('resume')
    expect(ranked.some(command => command.name === 'team-tasks')).toBe(false)
  })

  it('matches slash- and space-separated tokens', () => {
    const matches = fuzzyFilter(COMMANDS, 'team msg', command => [command.name, ...command.aliases ?? []])
    expect(matches.some(command => command.name === 'team-message')).toBe(true)
  })

  it('completes a partial command and keeps a trailing space', () => {
    const ctx = new Context()
    const state = completionState(ctx, '/he', 3)
    expect(state?.phase).toBe('command')
    expect(state?.items[0].value).toBe('/help ')
    const applied = applyCompletion('/he', 3, state!, state!.items[0])
    expect(applied).toEqual({ text: '/help ', cursor: 6 })
  })

  it('closes the palette once free-form arguments start', () => {
    const ctx = new Context()
    expect(completionState(ctx, '/team-message alice hi', 21)).toBeUndefined()
    // No team is mounted, so there is nothing to suggest for the first token.
    expect(completionState(ctx, '/team-message ', 14)).toBeUndefined()
  })

  it('opens the palette as soon as the prompt starts with a slash', () => {
    const ctx = new Context()
    const state = completionState(ctx, '/', 1)
    expect(state?.items.length).toBe(COMMANDS.length)
    expect(state?.query).toBe('')
  })
})

describe('editor', () => {
  it('handles CJK cursor movement and deletion', () => {
    const editor = new Editor()
    editor.insert('hello世界')
    expect(editor.text).toBe('hello世界')
    expect(editor.cursor).toBe(7)
    editor.moveLeft()
    editor.backspace()
    expect(editor.text).toBe('hello界')
    expect(editor.cursor).toBe(5)
  })

  it('keeps wrapped lines within the requested width', () => {
    const editor = new Editor()
    editor.insert('你好世界'.repeat(10))
    const layout = editor.layout(20)
    expect(layout.lines.every(line => visibleWidth(line) <= 20)).toBe(true)
    expect(layout.lines.length).toBeGreaterThan(1)
  })

  it('recalls history and restores the draft', () => {
    const editor = new Editor()
    editor.insert('first')
    expect(editor.consume()).toBe('first')
    editor.insert('draft')
    expect(editor.historyPrev()).toBe(true)
    expect(editor.text).toBe('first')
    expect(editor.historyNext()).toBe(true)
    expect(editor.text).toBe('draft')
  })
})

describe('session transcript', () => {
  it('rebuilds every turn of a resumed session, not just the last message', async () => {
    const dir = tempDir()
    const ctx = new Context()
    await mountServices(ctx, { sessions: { dir } })
    ctx.llm.register('mock', new ScriptedAdapter([text('first answer'), text('second answer')]))
    const agent = ctx.agents.create({ provider: 'mock', model: 'mock', sessionId: 'conv-ui' })
    agent.send('first question')
    await agent.whenIdle()
    agent.send('second question')
    await agent.whenIdle()
    await ctx.fiber.dispose()

    const resumedCtx = new Context()
    await mountServices(resumedCtx, { sessions: { dir } })
    const session = resumedCtx.sessions.open('conv-ui')
    const entries = transcriptFromSession(session)
    expect(entries.filter(entry => entry.kind === 'user').map(entry => entry.text)).toEqual([
      'first question',
      'second question',
    ])
    expect(entries.filter(entry => entry.kind === 'assistant').map(entry => entry.text)).toEqual([
      'first answer',
      'second answer',
    ])

    const events = resumedCtx.sessions.store!.load('conv-ui')
    const preview = previewFromEvents(events)
    expect(preview.title).toBe('first question')
    expect(preview.total).toBe(4)
    expect(preview.messages).toBe(4)
    await resumedCtx.fiber.dispose()
  })

  it('keeps the first user message as the session title', () => {
    const ctx = new Context()
    const session = new Session(ctx, 'titled')
    session.append('user/message', { message: createUserMessage('first question') })
    session.append('assistant/message', { message: createAssistantMessage([{ type: 'text', text: 'first answer' }]) })
    session.append('user/message', { message: createUserMessage('latest question') })
    session.append('assistant/message', { message: createAssistantMessage([{ type: 'text', text: 'latest answer' }]) })
    const preview = previewFromEvents(session.events)
    expect(preview.title).toBe('first question')
    expect(preview.total).toBe(4)
    // The preview shows the tail while the title still proves the whole branch loaded.
    expect(preview.entries).toHaveLength(4)
  })
})

describe('rendering', () => {
  it('bounds every rendered line to the terminal width', () => {
    const lines = renderTranscript([
      { kind: 'user', text: '你好，请解释一下这个模块的作用'.repeat(3) },
      {
        kind: 'assistant',
        text: '**bold** and `code`\n\n```ts\nconst value = "你好世界你好世界你好世界"\n```\n\n- item one\n- item two',
      },
      { kind: 'tool', name: 'bash', args: '{"command":"ls -la"}', content: 'line\n'.repeat(40) },
    ], 42, { toolLines: 6 })
    expect(lines.every(line => visibleWidth(line) <= 42)).toBe(true)
    expect(lines.length).toBeGreaterThan(10)
  })

  it('formats tool arguments on one line', () => {
    const formatted = formatToolArgs('{"command":"ls -la","cwd":"/tmp"}', 120)
    expect(formatted).toBe('command="ls -la" cwd="/tmp"')
  })

  it('bounds the resume preview panel', () => {
    const ctx = new Context()
    const session = new Session(ctx, 'preview')
    for (let index = 0; index < 20; index++) {
      session.append('user/message', { message: createUserMessage(`question ${index}`) })
      session.append('assistant/message', {
        message: createAssistantMessage([{ type: 'text', text: `answer ${index}` }]),
      })
    }
    const preview = previewFromEvents(session.events)
    const lines = renderPreview(preview, 50, 10)
    expect(lines.length).toBeLessThanOrEqual(10)
    expect(lines.every(line => visibleWidth(line) <= 50)).toBe(true)
  })
})
