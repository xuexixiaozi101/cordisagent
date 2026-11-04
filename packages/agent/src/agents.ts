/**
 * The agent registry and factory. Plugins create agents through
 * {@link AgentService.create}; the service owns their ordered teardown.
 *
 * @module @cordisjs/plugin-agent/agents
 */

import { Context, Service } from 'cordis'
import { Agent } from './agent.ts'
import { validateModelProfile } from './settings.ts'
import type { AgentOptions, CreateAgentOptions } from './types.ts'

/** Declarative startup configuration. */
export interface AgentServiceConfig {
  /** Agents created and left idle when the plugin loads. */
  agents?: AgentOptions[]
}

export class AgentService extends Service {
  static inject = ['llm', 'tools', 'sessions']

  private readonly agents = new Map<string, Agent>()

  constructor(ctx: Context, config: AgentServiceConfig = {}) {
    super(ctx, 'agents')
    ctx.effect(() => () => {
      for (const agent of [...this.agents.values()]) agent.dispose()
      this.agents.clear()
    }, 'ctx.agents')

    for (const options of config.agents ?? []) {
      this.create(options)
    }
  }

  /** Create a fresh agent over a new or supplied session. */
  create(options: CreateAgentOptions): Agent {
    const profile = this.ctx.get('settings')?.model
    const resolved: AgentOptions = {
      ...options,
      provider: options.provider || profile?.provider,
      model: options.model || profile?.model,
      contextWindow: options.contextWindow ?? profile?.contextWindow,
      maxTokens: options.maxTokens ?? profile?.maxTokens,
      temperature: options.temperature ?? profile?.temperature,
      requestTimeoutMs: options.requestTimeoutMs ?? profile?.requestTimeoutMs,
      pricing: options.pricing ?? profile?.pricing,
      maxTurnTokens: options.maxTurnTokens,
      maxSessionTokens: options.maxSessionTokens,
    }
    if (resolved.maxTurnTokens !== undefined && (!Number.isFinite(resolved.maxTurnTokens) || resolved.maxTurnTokens < 0)) {
      throw new Error('maxTurnTokens must be zero or a positive number')
    }
    if (resolved.maxSessionTokens !== undefined && (!Number.isFinite(resolved.maxSessionTokens) || resolved.maxSessionTokens < 0)) {
      throw new Error('maxSessionTokens must be zero or a positive number')
    }
    validateModelProfile({
      provider: resolved.provider ?? '',
      model: resolved.model ?? '',
      ...resolved.contextWindow === undefined ? {} : { contextWindow: resolved.contextWindow },
      ...resolved.maxTokens === undefined ? {} : { maxTokens: resolved.maxTokens },
      ...resolved.temperature === undefined ? {} : { temperature: resolved.temperature },
      ...resolved.requestTimeoutMs === undefined ? {} : { requestTimeoutMs: resolved.requestTimeoutMs },
    })
    const session = options.session ?? this.ctx.sessions.create(options.sessionId)
    if (this.agents.has(session.id)) {
      throw new Error(`agent "${session.id}" is already registered`)
    }
    const agent = new Agent(this.ctx, session, resolved)
    this.agents.set(agent.id, agent)
    this.ctx.emit('agent/created', agent)
    return agent
  }

  get(id: string): Agent | undefined {
    return this.agents.get(id)
  }

  list(): Agent[] {
    return [...this.agents.values()]
  }

  /** Tear down and forget one agent. */
  delete(id: string): boolean {
    const agent = this.agents.get(id)
    if (!agent) return false
    this.agents.delete(id)
    agent.dispose()
    this.ctx.emit('agent/disposed', agent)
    return true
  }
}

export default AgentService
