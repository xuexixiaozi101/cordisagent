/**
 * Model-facing teammate tools. The lead sees all six; workers receive only
 * `team_message` and `team_task` (via their tool allowlist). Identity is
 * resolved from {@link ToolCallContext.agent}, so a single global registration
 * serves every actor without per-worker closures.
 *
 * @module @cordisjs/plugin-agent/team-tools
 */

import type { Agent } from './agent.ts'
import type { TaskActionInput, TaskStatus } from './task-board.ts'
import type { TeamControl } from './team.ts'
import {
  BROADCAST_RECIPIENT,
  MAX_ROUNDS,
  MAX_TEAM_MESSAGES,
  MAX_WORKERS,
  type TeamLaunchConfig,
  type TeamMode,
  type WaitCondition,
  type WorkerSpec,
} from './team-types.ts'
import type { ToolDefinition, ToolResult } from './types.ts'

const MODES: TeamMode[] = ['parallel', 'debate', 'review']
const TASK_STATUSES: TaskStatus[] = ['pending', 'in_progress', 'completed', 'cancelled']
const TASK_ACTIONS: TaskActionInput['action'][] = ['list', 'get', 'create', 'claim', 'assign', 'update']
const WAIT_CONDITIONS: WaitCondition[] = ['all_idle', 'tasks_complete', 'new_message']

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? value as Record<string, unknown> : {}
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function requireString(value: unknown, name: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${name} is required.`)
  return value.trim()
}

function optionalInteger(value: unknown): number | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isInteger(value)) throw new Error('expected an integer.')
  return value
}

function parseWorkers(value: unknown): WorkerSpec[] {
  if (!Array.isArray(value)) throw new Error('workers must be an array.')
  return value.map((entry, index) => {
    const worker = asObject(entry)
    const tools = worker.tools
    return {
      name: requireString(worker.name, `workers[${index}].name`),
      role: requireString(worker.role, `workers[${index}].role`),
      task: requireString(worker.task, `workers[${index}].task`),
      ...tools === undefined ? {} : { tools: Array.isArray(tools) ? tools.map(String) : [] },
    }
  })
}

function parseTaskInput(args: Record<string, unknown>): TaskActionInput {
  const action = requireString(args.action, 'action') as TaskActionInput['action']
  if (!TASK_ACTIONS.includes(action)) throw new Error(`action must be one of: ${TASK_ACTIONS.join(', ')}.`)
  const status = optionalString(args.status) as TaskStatus | undefined
  if (status && !TASK_STATUSES.includes(status)) throw new Error(`status must be one of: ${TASK_STATUSES.join(', ')}.`)
  const dependsOn = args.dependsOn
  if (dependsOn !== undefined && !Array.isArray(dependsOn)) throw new Error('dependsOn must be an array of task ids.')
  return {
    action,
    ...optionalInteger(args.id) === undefined ? {} : { id: optionalInteger(args.id) },
    ...optionalString(args.title) === undefined ? {} : { title: optionalString(args.title) },
    ...optionalString(args.description) === undefined ? {} : { description: optionalString(args.description) },
    ...optionalString(args.owner) === undefined ? {} : { owner: optionalString(args.owner) },
    ...status === undefined ? {} : { status },
    ...dependsOn === undefined ? {} : { dependsOn: (dependsOn as unknown[]).map(Number) },
    ...optionalString(args.result) === undefined ? {} : { result: optionalString(args.result) },
  }
}

/** Build the model-facing teammate tools bound to a team control surface. */
export function createTeamTools(control: TeamControl): ToolDefinition[] {
  const text = (content: string): ToolResult => ({ content })
  const assertLead = (agent: Agent): void => {
    if (control.workerNameOf(agent)) throw new Error('Workers cannot use this tool; only the lead can.')
  }

  const teamCreate: ToolDefinition = {
    name: 'team_create',
    description:
      'Create 1-8 persistent workers with independent contexts, shared tasks, and peer messaging.'
      + ' Modes: parallel, debate, review. Workers start asynchronously.',
    parameters: {
      type: 'object',
      properties: {
        objective: { type: 'string', description: 'Overall team objective and success criteria' },
        mode: {
          type: 'string',
          enum: MODES,
          description:
            'parallel=independent work, debate=competing hypotheses and falsification, '
            + 'review=producer/critic quality gates',
        },
        workers: {
          type: 'array',
          minItems: 1,
          maxItems: MAX_WORKERS,
          items: {
            type: 'object',
            properties: {
              name: { type: 'string', description: 'Stable unique worker name (letters/digits/_/-)' },
              role: { type: 'string', description: 'Distinct perspective, specialty, or adversarial role' },
              task: { type: 'string', description: 'Self-contained initial assignment with expected deliverable and context' },
              tools: { type: 'array', items: { type: 'string' }, description: 'Optional built-in tool allowlist' },
            },
            required: ['name', 'role', 'task'],
          },
        },
        maxRounds: { type: 'integer', minimum: 1, maximum: MAX_ROUNDS, description: 'Maximum wake-up rounds per worker. Default 8.' },
        maxMessages: { type: 'integer', minimum: 1, maximum: MAX_TEAM_MESSAGES, description: 'Whole-team message budget. Default 200.' },
      },
      required: ['objective', 'mode', 'workers'],
    },
    execute(args, context) {
      assertLead(context.agent)
      const input = asObject(args)
      if (control.hasTeam()) throw new Error('A teammate team is already active. Shut it down first.')
      const mode = requireString(input.mode, 'mode') as TeamMode
      if (!MODES.includes(mode)) throw new Error(`mode must be one of: ${MODES.join(', ')}.`)
      const config: TeamLaunchConfig = {
        objective: requireString(input.objective, 'objective'),
        mode,
        workers: parseWorkers(input.workers),
        maxRounds: optionalInteger(input.maxRounds) ?? 8,
        maxMessages: optionalInteger(input.maxMessages) ?? 200,
      }
      const snapshot = control.createTeam(config, context.agent)
      return text(
        `Created ${snapshot.id} with ${snapshot.workers.length} workers in ${snapshot.mode} mode.`
          + ' Workers are running asynchronously. Use team_status or team_wait;'
          + ' incoming teammate messages are delivered automatically.',
      )
    },
  }

  const teamMessage: ToolDefinition = {
    name: 'team_message',
    description: `Send direction, context, questions, or challenges to one teammate. Use "${BROADCAST_RECIPIENT}" to broadcast.`,
    parameters: {
      type: 'object',
      properties: {
        recipient: { type: 'string', description: `Worker name or "${BROADCAST_RECIPIENT}" to broadcast` },
        content: { type: 'string', description: 'Direction, question, challenge, context, or handoff' },
        summary: { type: 'string', description: 'Short summary for activity displays' },
      },
      required: ['recipient', 'content'],
    },
    execute(args, context) {
      const input = asObject(args)
      const messages = control.sendMessage(
        control.actorOf(context.agent),
        requireString(input.recipient, 'recipient'),
        requireString(input.content, 'content'),
        optionalString(input.summary),
      )
      return text(`Delivered ${messages.length} message(s): ${messages.map(message => `#${message.id}→${message.to}`).join(', ')}`)
    },
  }

  const teamTask: ToolDefinition = {
    name: 'team_task',
    description: 'Manage the shared dependency-aware task board: list/get/create/claim/assign/update.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: TASK_ACTIONS },
        id: { type: 'integer', minimum: 1 },
        title: { type: 'string', description: 'Required for create' },
        description: { type: 'string', description: 'Detailed task context and deliverable' },
        owner: { type: 'string', description: 'Worker name for create/assign; omit for unassigned' },
        status: { type: 'string', enum: TASK_STATUSES },
        dependsOn: { type: 'array', items: { type: 'integer', minimum: 1 }, description: 'Dependency ids for create' },
        result: { type: 'string', description: 'Completion evidence or intermediate result' },
      },
      required: ['action'],
    },
    execute(args, context) {
      const result = control.taskAction(control.actorOf(context.agent), parseTaskInput(asObject(args)))
      return text(result.text)
    },
  }

  const teamStatus: ToolDefinition = {
    name: 'team_status',
    description: 'Inspect worker state, activity, task progress, recent messages, and worker token totals.',
    parameters: { type: 'object', properties: {} },
    execute(_args, context) {
      assertLead(context.agent)
      return text(control.formatStatus())
    },
  }

  const teamWait: ToolDefinition = {
    name: 'team_wait',
    description: 'Wait for all workers to become idle, all tasks to complete, or a new team message.',
    parameters: {
      type: 'object',
      properties: {
        condition: { type: 'string', enum: WAIT_CONDITIONS, description: 'Default all_idle' },
        timeoutSeconds: { type: 'integer', minimum: 1, maximum: 600, description: 'Default 120' },
      },
    },
    async execute(args, context) {
      assertLead(context.agent)
      const input = asObject(args)
      const condition = (optionalString(input.condition) ?? 'all_idle') as WaitCondition
      if (!WAIT_CONDITIONS.includes(condition)) throw new Error(`condition must be one of: ${WAIT_CONDITIONS.join(', ')}.`)
      const timeoutSeconds = optionalInteger(input.timeoutSeconds) ?? 120
      const result = await control.waitFor(condition, timeoutSeconds * 1_000, context.signal)
      return text(`${result.reached ? 'Condition reached' : 'Wait timed out'}: ${condition}\n\n${control.formatStatus()}`)
    },
  }

  const teamShutdown: ToolDefinition = {
    name: 'team_shutdown',
    description: 'Gracefully abort and dispose one teammate or the entire team after results are synthesized.',
    parameters: {
      type: 'object',
      properties: { worker: { type: 'string', description: 'One worker to stop; omit to stop the whole team' } },
    },
    async execute(args, context) {
      assertLead(context.agent)
      const worker = optionalString(asObject(args).worker)
      const snapshot = await control.shutdown(worker)
      return text(snapshot ? (worker ? `Stopped teammate ${worker}.` : `Stopped team ${snapshot.id}.`) : 'No team was active.')
    },
  }

  return [teamCreate, teamMessage, teamTask, teamStatus, teamWait, teamShutdown]
}
