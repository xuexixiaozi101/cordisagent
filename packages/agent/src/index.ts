/**
 * Composable agent loop for cordis.
 *
 * Mount the services individually for full control, or use the default
 * {@link agentHarness} plugin to mount the standard composition:
 *
 * ```ts
 * const ctx = new Context()
 * await ctx.plugin(agentHarness, {
 *   settings: { dir: './examples/agent' },
 *   sessions: { dir: './.sessions' },
 * })
 * await ctx.plugin(OpenAIAdapterPlugin)
 * const agent = ctx.agents.create({})
 * agent.send('hello')
 * await agent.whenIdle()
 * ```
 *
 * @module @cordisjs/plugin-agent
 */

import type { Context } from 'cordis'
import { AgentService } from './agents.ts'
import type { AgentOptions } from './types.ts'
import { CompactionService } from './compaction-service.ts'
import { codingPrompt, type CodingPromptConfig } from './coding-prompt.ts'
import { LlmService } from './llm.ts'
import { type McpConfig, mcpServers } from './mcp.ts'
import { type SkillsConfig, SkillsService } from './skills.ts'
import { SessionService } from './session.ts'
import type { SessionServiceConfig } from './session.ts'
import { SettingsService } from './settings.ts'
import type { SettingsConfig } from './settings.ts'
import { SystemPromptService } from './system-prompt.ts'
import { ToolsService } from './tools.ts'

export * from './types.ts'
export * from './message.ts'
export * from './session.ts'
export * from './session-export.ts'
export * from './persistence.ts'
export * from './settings.ts'
export * from './system-prompt.ts'
export * from './coding-prompt.ts'
export * from './prompt-templates.ts'
export * from './skills.ts'
export * from './mcp.ts'
export * from './truncate.ts'
export * from './output-files.ts'
export * from './output-accumulator.ts'
export * from './compaction.ts'
export * from './compaction-service.ts'
export * from './task-board.ts'
export * from './team-types.ts'
export * from './team.ts'
export * from './team-tools.ts'
export * from './llm.ts'
export * from './tools.ts'
export * from './file-mutation-queue.ts'
export * from './builtin-tools.ts'
export * from './agent.ts'
export * from './agents.ts'
export * from './openai.ts'

/** Full standard composition configuration. */
export interface HarnessConfig {
  settings?: SettingsConfig
  sessions?: SessionServiceConfig
  agents?: AgentOptions[]
  /** Summarizer policy; omit for the plugin defaults. */
  compaction?: ConstructorParameters<typeof CompactionService>[1]
  /** Default coding prompt/context discovery; `false` disables it. */
  codingPrompt?: CodingPromptConfig | false
  /** Skill discovery; `false` disables it. */
  skills?: SkillsConfig | false
  /** MCP stdio servers; omitted/`false` disables them. */
  mcp?: McpConfig | false
}

/** Standard composition: settings, llm, tools, prompt, sessions, agents. */
export function agentHarness(ctx: Context, config: HarnessConfig = {}): void {
  ctx.plugin(LlmService)
  ctx.plugin(ToolsService)
  if (config.mcp !== false && config.mcp) ctx.plugin(mcpServers, config.mcp)
  ctx.plugin(SettingsService, config.settings ?? {})
  ctx.plugin(SystemPromptService)
  if (config.codingPrompt !== false) ctx.plugin(codingPrompt, config.codingPrompt ?? {})
  if (config.skills !== false) ctx.plugin(SkillsService, config.skills ?? {})
  ctx.plugin(SessionService, config.sessions ?? {})
  ctx.plugin(CompactionService, config.compaction ?? {})
  ctx.plugin(AgentService, { agents: config.agents })
}

/** Await {@link agentHarness}'s child plugins before returning. */
export async function mountHarness(ctx: Context, config: HarnessConfig = {}): Promise<void> {
  await ctx.plugin(LlmService)
  await ctx.plugin(ToolsService)
  if (config.mcp !== false && config.mcp) await ctx.plugin(mcpServers, config.mcp)
  await ctx.plugin(SettingsService, config.settings ?? {})
  await ctx.plugin(SystemPromptService)
  if (config.codingPrompt !== false) await ctx.plugin(codingPrompt, config.codingPrompt ?? {})
  if (config.skills !== false) await ctx.plugin(SkillsService, config.skills ?? {})
  await ctx.plugin(SessionService, config.sessions ?? {})
  await ctx.plugin(CompactionService, config.compaction ?? {})
  await ctx.plugin(AgentService, { agents: config.agents })
}

export default agentHarness
