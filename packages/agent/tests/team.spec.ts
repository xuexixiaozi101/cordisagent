import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { Context } from 'cordis'
import {
  LEAD_NAME,
  TaskBoard,
  TeamService,
  type GenerateOptions,
  type LlmAdapter,
  type StreamChunk,
  type TeamLaunchConfig,
} from '../src/index.js'
import { mountServices, text } from './helpers.js'

/** Deterministic adapter: replies are produced per request by a callback. */
class TeamAdapter implements LlmAdapter {
  readonly calls: GenerateOptions[] = []

  constructor(private readonly reply: (options: GenerateOptions, call: number) => StreamChunk[]) {}

  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const call = this.calls.length
    this.calls.push(options)
    for (const chunk of this.reply(options, call)) {
      await Promise.resolve()
      yield chunk
    }
  }
}

function lastUserText(options: GenerateOptions): string {
  for (let i = options.messages.length - 1; i >= 0; i--) {
    const message = options.messages[i]
    if (message.role !== 'user') continue
    return message.content.filter(block => block.type === 'text').map(block => (block as { text: string }).text).join('')
  }
  return ''
}

function hasToolCall(options: GenerateOptions, name: string): boolean {
  return options.messages.some(message =>
    message.content.some(block => block.type === 'tool-call' && block.name === name),
  )
}

function toolCall(id: string, name: string, args: unknown): StreamChunk[] {
  return [
    { type: 'tool-call-delta', index: 0, id, name, argumentsDelta: JSON.stringify(args) },
    { type: 'finish', reason: 'tool-calls' },
  ]
}

const ONE_WORKER: TeamLaunchConfig = {
  objective: 'investigate the bug',
  mode: 'parallel',
  workers: [{ name: 'alice', role: 'investigator', task: 'inspect the logs' }],
  maxRounds: 8,
  maxMessages: 50,
}

async function setupTeam(adapter: LlmAdapter, config: TeamLaunchConfig = ONE_WORKER) {
  const ctx = new Context()
  await mountServices(ctx)
  await ctx.plugin(TeamService)
  ctx.llm.register('mock', adapter)
  const lead = ctx.agents.create({ provider: 'mock', model: 'mock' })
  const snapshot = ctx.team.createTeam(config, lead)
  return { ctx, lead, snapshot }
}

describe('task board', () => {
  it('creates, claims, and completes a task with evidence', () => {
    const board = new TaskBoard()
    const task = board.create(LEAD_NAME, { title: 'write tests', description: 'cover the board' })
    expect(task.status).toBe('pending')
    expect(task.available).toBe(true)

    const claimed = board.claim('alice', task.id)
    expect(claimed.status).toBe('in_progress')
    expect(claimed.owner).toBe('alice')

    const done = board.update('alice', task.id, 'completed', 'tests pass')
    expect(done.status).toBe('completed')
    expect(done.result).toBe('tests pass')
    expect(board.allComplete()).toBe(true)
  })

  it('blocks a dependent task until its dependency completes', () => {
    const board = new TaskBoard()
    const first = board.create(LEAD_NAME, { title: 'first' })
    const second = board.create(LEAD_NAME, { title: 'second', dependsOn: [first.id] })
    expect(second.blocked).toBe(true)
    expect(() => board.claim('alice', second.id)).toThrow(/blocked/)

    board.update('lead', first.id, 'completed')
    expect(board.get(second.id).blocked).toBe(false)
    expect(board.claim('alice', second.id).owner).toBe('alice')
  })

  it('lets a teammate only self-assign, while the lead can assign anyone', () => {
    const board = new TaskBoard()
    const task = board.create(LEAD_NAME, { title: 'work' })
    expect(() => board.assign('alice', task.id, 'bob')).toThrow(/lead or user/)
    const assigned = board.assign(LEAD_NAME, task.id, 'bob')
    expect(assigned.owner).toBe('bob')
    expect(() => board.claim('alice', task.id)).toThrow(/assigned to bob/)
  })

  it('rejects non-owners updating a task', () => {
    const board = new TaskBoard()
    const task = board.create(LEAD_NAME, { title: 'work', owner: 'alice' })
    expect(() => board.update('bob', task.id, 'completed')).toThrow(/not owned/)
  })
})

describe('team service', () => {
  it('persists worker sessions and exposes their transcripts', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agent-team-'))
    const ctx = new Context()
    await mountServices(ctx, { sessions: { dir } })
    await ctx.plugin(TeamService)
    ctx.llm.register('mock', new TeamAdapter(() => text('worker result')))
    const lead = ctx.agents.create({ provider: 'mock', model: 'mock' })
    ctx.team.createTeam(ONE_WORKER, lead)
    await ctx.team.waitFor('all_idle', 5_000)

    const worker = ctx.team.snapshot().workers[0]
    expect(worker.sessionId).toContain('alice')
    expect(ctx.team.transcript('alice').length).toBeGreaterThan(0)
    expect(ctx.sessions.persisted()).toContain(worker.sessionId)
    await ctx.fiber.dispose()
    rmSync(dir, { recursive: true, force: true })
  })

  it('creates workers and reports a settled worker to the lead', async () => {
    const adapter = new TeamAdapter(() => text('worker result'))
    const { ctx, snapshot } = await setupTeam(adapter)

    expect(snapshot.workers.map(worker => worker.name)).toEqual(['alice'])
    expect(ctx.agents.list()).toHaveLength(2)

    await ctx.team.waitFor('all_idle', 5_000)
    const messages = ctx.team.snapshot().messages
    expect(messages.some(message => message.from === 'alice' && message.to === LEAD_NAME)).toBe(true)

    await ctx.fiber.dispose()
  })

  it('restores the team roster, tasks, and transcripts after a restart', async () => {
    const sessions = mkdtempSync(join(tmpdir(), 'agent-team-restore-'))
    const first = new Context()
    await mountServices(first, { sessions: { dir: sessions } })
    await first.plugin(TeamService)
    first.llm.register('mock', new TeamAdapter(() => text('worker result')))
    const lead = first.agents.create({ provider: 'mock', model: 'mock', sessionId: 'lead-session' })
    first.team.createTeam(ONE_WORKER, lead)
    await first.team.waitFor('all_idle', 5_000)
    first.team.flush()
    const teamId = first.team.snapshot().id
    await first.fiber.dispose()

    const second = new Context()
    await mountServices(second, { sessions: { dir: sessions } })
    const restoredLead = second.agents.create({ provider: 'mock', model: 'mock', sessionId: 'lead-session' })
    await second.plugin(TeamService)
    const snapshot = second.team.snapshot()
    expect(snapshot.id).toBe(teamId)
    expect(snapshot.workers.map(worker => worker.name)).toEqual(['alice'])
    expect(snapshot.tasks).toHaveLength(1)
    expect(second.team.actorOf(restoredLead)).toBe(LEAD_NAME)
    expect(second.team.transcript('alice').length).toBeGreaterThan(0)
    await second.fiber.dispose()
    rmSync(sessions, { recursive: true, force: true })
  })

  it('provisions isolated worktrees when enabled and removes them on shutdown', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'agent-team-repo-'))
    const sessions = mkdtempSync(join(tmpdir(), 'agent-team-sessions-'))
    execFileSync('git', ['init'], { cwd: repo, stdio: 'pipe' })
    writeFileSync(join(repo, 'file.txt'), 'committed content')
    execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'pipe' })
    execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'init'], { cwd: repo, stdio: 'pipe' })

    const ctx = new Context()
    await mountServices(ctx, { sessions: { dir: sessions } })
    await ctx.plugin(TeamService, { worktrees: true })
    ctx.llm.register('mock', new TeamAdapter(() => text('worker result')))
    const lead = ctx.agents.create({ provider: 'mock', model: 'mock', cwd: repo })
    ctx.team.createTeam(ONE_WORKER, lead)
    await ctx.team.waitFor('all_idle', 5_000)

    const workspace = ctx.team.snapshot().workers[0].workspace
    expect(workspace).toBeTruthy()
    expect(existsSync(join(workspace!, 'file.txt'))).toBe(true)
    await ctx.team.shutdown()
    expect(existsSync(workspace!)).toBe(false)
    await ctx.fiber.dispose()
    rmSync(repo, { recursive: true, force: true })
    rmSync(sessions, { recursive: true, force: true })
  })

  it('scopes worker tools so they cannot create nested teams', async () => {
    const adapter = new TeamAdapter(() => text('done'))
    const { ctx } = await setupTeam(adapter)
    const worker = ctx.agents.list().find(agent => agent.id.includes('alice'))!
    expect(worker.options.tools).toContain('team_message')
    expect(worker.options.tools).toContain('team_task')
    expect(worker.options.tools).not.toContain('team_create')
    expect(worker.options.includeSystemPrompt).toBe(false)
    await ctx.fiber.dispose()
  })

  it('wakes a worker on a lead message and routes its reply back', async () => {
    const adapter = new TeamAdapter(options => {
      const last = lastUserText(options)
      if (last.includes('Message from lead') && !hasToolCall(options, 'team_message')) {
        return toolCall('c1', 'team_message', { recipient: LEAD_NAME, content: 'ack from worker' })
      }
      return text(last.includes('Message from lead') ? 'acknowledged' : 'idle result')
    })
    const { ctx } = await setupTeam(adapter)
    await ctx.team.waitFor('all_idle', 5_000)

    const before = ctx.team.snapshot().messageCount
    ctx.team.sendMessage(LEAD_NAME, 'alice', 'please send status')
    await ctx.team.waitFor('new_message', 5_000)

    const replies = ctx.team.snapshot().messages.filter(
      message => message.from === 'alice' && message.content.includes('ack from worker'),
    )
    expect(replies.length).toBe(1)
    const aliceToLead = ctx.team.snapshot().messages.filter(
      message => message.from === 'alice' && message.to === LEAD_NAME,
    )
    expect(aliceToLead.length).toBeGreaterThanOrEqual(1)
    void before

    await ctx.fiber.dispose()
  })

  it('broadcasts from a worker to peers and the lead', async () => {
    const adapter = new TeamAdapter(() => text('idle'))
    const { ctx } = await setupTeam(adapter, {
      ...ONE_WORKER,
      workers: [
        { name: 'alice', role: 'a', task: 'ta' },
        { name: 'bob', role: 'b', task: 'tb' },
      ],
    })
    await ctx.team.waitFor('all_idle', 5_000)
    const delivered = ctx.team.sendMessage('alice', '*', 'shared finding')
    const recipients = delivered.map(message => message.to).sort()
    expect(recipients).toEqual([LEAD_NAME, 'bob'].sort())
    await ctx.fiber.dispose()
  })

  it('validates worker specs', async () => {
    const ctx = new Context()
    await mountServices(ctx)
    await ctx.plugin(TeamService)
    const lead = ctx.agents.create({ provider: 'mock', model: 'mock' })
    expect(() => ctx.team.createTeam({ ...ONE_WORKER, workers: [] }, lead)).toThrow(/between 1 and/)
    expect(() => ctx.team.createTeam({
      ...ONE_WORKER,
      workers: [{ name: 'lead', role: 'r', task: 't' }],
    }, lead)).toThrow(/Reserved/)
    expect(() => ctx.team.createTeam({
      ...ONE_WORKER,
      workers: [
        { name: 'alice', role: 'r', task: 't' },
        { name: 'Alice', role: 'r', task: 't' },
      ],
    }, lead)).toThrow(/Duplicate/)
    expect(() => ctx.team.createTeam({
      ...ONE_WORKER,
      workers: [{ name: 'alice', role: 'r', task: 't', tools: ['nope'] }],
    }, lead)).toThrow(/unsupported/)
    await ctx.fiber.dispose()
  })

  it('times out when the condition is not reached', async () => {
    const adapter = new TeamAdapter(() => text('done'))
    const { ctx } = await setupTeam(adapter)
    const result = await ctx.team.waitFor('tasks_complete', 150)
    expect(result.reached).toBe(false)
    expect(result.timedOut).toBe(true)
    await ctx.fiber.dispose()
  })

  it('shuts down a single worker and then the team', async () => {
    const adapter = new TeamAdapter(() => text('done'))
    const { ctx } = await setupTeam(adapter)
    await ctx.team.waitFor('all_idle', 5_000)
    await ctx.team.shutdown('alice')
    expect(ctx.team.snapshot().workers[0].status).toBe('stopped')
    expect(ctx.agents.list()).toHaveLength(1)
    await ctx.team.shutdown()
    expect(ctx.team.hasTeam()).toBe(false)
    await ctx.fiber.dispose()
  })
})
