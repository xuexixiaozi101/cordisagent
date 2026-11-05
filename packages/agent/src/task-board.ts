/**
 * The shared teammate task board: a dependency-aware state machine that both
 * the lead and every worker mutate through `team_task`.
 *
 * All transitions are synchronous, so each claim/update is an atomic critical
 * section. A task with unfinished dependencies is `blocked` and cannot be
 * claimed; completing a dependency makes its dependents claimable.
 *
 * @module @cordisjs/plugin-agent/task-board
 */

/** Lifecycle of one shared task. */
export type TaskStatus = 'pending' | 'in_progress' | 'completed' | 'cancelled'

/** One task on the shared board. */
export interface TeamTask {
  id: number
  title: string
  description: string
  status: TaskStatus
  owner?: string
  dependsOn: number[]
  createdBy: string
  createdAt: number
  updatedAt: number
  result?: string
}

/** A task projected with its derived availability. */
export interface TeamTaskView extends TeamTask {
  /** Pending but held back by unfinished dependencies. */
  blocked: boolean
  /** Pending, unblocked, and unowned: claimable by any worker. */
  available: boolean
}

export interface CreateTaskInput {
  title: string
  description?: string
  owner?: string
  dependsOn?: number[]
}

export interface TaskActionInput {
  action: 'list' | 'get' | 'create' | 'claim' | 'assign' | 'update'
  id?: number
  title?: string
  description?: string
  owner?: string
  status?: TaskStatus
  dependsOn?: number[]
  result?: string
}

export interface TaskActionResult {
  text: string
  task?: TeamTaskView
  tasks?: TeamTaskView[]
}

/** Hard cap on the number of tasks a board holds. */
export const MAX_TASKS = 128
const MAX_TITLE = 500
const MAX_TEXT = 20_000

function isPrivileged(actor: string): boolean {
  return actor === 'lead' || actor === 'user'
}

function cloneTask(task: TeamTask): TeamTask {
  return { ...task, dependsOn: [...task.dependsOn] }
}

export class TaskBoard {
  private readonly tasks = new Map<number, TeamTask>()
  private nextId = 1

  create(actor: string, input: CreateTaskInput): TeamTaskView {
    if (this.tasks.size >= MAX_TASKS) throw new Error(`Task board limit reached (${MAX_TASKS}).`)
    const title = input.title.trim()
    if (!title) throw new Error('Task title is required.')
    if (title.length > MAX_TITLE) throw new Error(`Task title is too long (max ${MAX_TITLE} characters).`)

    const description = input.description?.trim() ?? ''
    if (description.length > MAX_TEXT) throw new Error(`Task description is too long (max ${MAX_TEXT} characters).`)

    const dependsOn = [...new Set(input.dependsOn ?? [])]
    for (const dependencyId of dependsOn) {
      if (!this.tasks.has(dependencyId)) throw new Error(`Dependency task #${dependencyId} does not exist.`)
    }

    const owner = input.owner?.trim() || undefined
    if (owner && !isPrivileged(actor) && owner !== actor) {
      throw new Error('A teammate can only create an unassigned task or assign it to itself.')
    }

    const now = Date.now()
    const task: TeamTask = {
      id: this.nextId++,
      title,
      description,
      status: 'pending',
      ...owner === undefined ? {} : { owner },
      dependsOn,
      createdBy: actor,
      createdAt: now,
      updatedAt: now,
    }
    this.tasks.set(task.id, task)
    return this.view(task)
  }

  get(id: number): TeamTaskView {
    return this.view(this.requireTask(id))
  }

  list(): TeamTaskView[] {
    return [...this.tasks.values()].sort((a, b) => a.id - b.id).map(task => this.view(task))
  }

  claim(actor: string, id?: number): TeamTaskView {
    const candidates = this.list().filter(
      task => task.status === 'pending' && !task.blocked && (task.owner === undefined || task.owner === actor),
    )
    const selected = id === undefined ? candidates[0] : candidates.find(task => task.id === id)

    if (!selected) {
      if (id !== undefined) {
        const task = this.requireTask(id)
        if (task.status !== 'pending') throw new Error(`Task #${id} is ${task.status}, not pending.`)
        if (this.isBlocked(task)) throw new Error(`Task #${id} is blocked by unfinished dependencies.`)
        if (task.owner && task.owner !== actor) throw new Error(`Task #${id} is assigned to ${task.owner}.`)
      }
      throw new Error('No unblocked task is available to claim.')
    }

    const task = this.requireTask(selected.id)
    task.owner = actor
    task.status = 'in_progress'
    task.updatedAt = Date.now()
    return this.view(task)
  }

  assign(actor: string, id: number, owner?: string): TeamTaskView {
    if (!isPrivileged(actor)) throw new Error('Only the lead or user can assign tasks directly.')
    const task = this.requireTask(id)
    if (task.status === 'completed' || task.status === 'cancelled') {
      throw new Error(`Task #${id} is ${task.status} and cannot be reassigned.`)
    }
    const normalized = owner?.trim()
    if (normalized) task.owner = normalized
    else delete task.owner
    task.updatedAt = Date.now()
    return this.view(task)
  }

  update(actor: string, id: number, status?: TaskStatus, result?: string): TeamTaskView {
    const task = this.requireTask(id)
    const privileged = isPrivileged(actor)
    if (!privileged && task.owner !== actor) {
      throw new Error(`Task #${id} is not owned by ${actor}; claim it before updating it.`)
    }

    if (status) {
      if ((status === 'in_progress' || status === 'completed') && this.isBlocked(task)) {
        throw new Error(`Task #${id} is blocked by unfinished dependencies.`)
      }
      if (!privileged && task.status === 'completed' && status !== 'completed') {
        throw new Error('Only the lead or user can reopen a completed task.')
      }
      if (!privileged && status === 'pending') {
        throw new Error('Only the lead or user can move a task back to pending.')
      }
      if (status === 'in_progress' && !task.owner) task.owner = actor
      task.status = status
    }

    if (result !== undefined) {
      const normalized = result.trim()
      if (normalized.length > MAX_TEXT) throw new Error(`Task result is too long (max ${MAX_TEXT} characters).`)
      if (normalized) task.result = normalized
      else delete task.result
    }
    task.updatedAt = Date.now()
    return this.view(task)
  }

  /** Serialise the board for team persistence. */
  toJSON(): TeamTask[] {
    return this.list().map(task => cloneTask(task))
  }

  /** Restore a previously serialised board. */
  restore(tasks: TeamTask[]): void {
    this.tasks.clear()
    this.nextId = 1
    for (const raw of tasks.slice(0, MAX_TASKS)) {
      if (!Number.isInteger(raw.id) || raw.id < 1) continue
      this.tasks.set(raw.id, {
        ...raw,
        dependsOn: [...new Set(raw.dependsOn ?? [])],
      })
      this.nextId = Math.max(this.nextId, raw.id + 1)
    }
  }

  /** Whether every non-cancelled task is completed (false for an empty board). */
  allComplete(): boolean {
    const active = [...this.tasks.values()].filter(task => task.status !== 'cancelled')
    return active.length > 0 && active.every(task => task.status === 'completed')
  }

  private requireTask(id: number): TeamTask {
    if (!Number.isInteger(id) || id < 1) throw new Error('A valid positive task id is required.')
    const task = this.tasks.get(id)
    if (!task) throw new Error(`Task #${id} does not exist.`)
    return task
  }

  private isBlocked(task: TeamTask): boolean {
    return task.dependsOn.some(dependencyId => this.tasks.get(dependencyId)?.status !== 'completed')
  }

  private view(task: TeamTask): TeamTaskView {
    const cloned = cloneTask(task)
    const blocked = cloned.status === 'pending' && this.isBlocked(cloned)
    return {
      ...cloned,
      blocked,
      available: cloned.status === 'pending' && !blocked && cloned.owner === undefined,
    }
  }
}
