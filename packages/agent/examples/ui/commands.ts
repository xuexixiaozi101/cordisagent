/**
 * Slash-command catalog and live completion.
 *
 * Command names are stored without the leading slash; the UI prepends `/` when
 * rendering. `completionState` is the single entry point used by both the app
 * and the tests: it returns the command palette for a partial command token or
 * the argument palette for commands that expose `completeArgs` (teammates).
 *
 * @module examples/ui/commands
 */

import type { Context } from 'cordis'
import type { PromptTemplate } from '../../src/index.ts'
import { fuzzyFilter, rankCommands } from './fuzzy.ts'

/** One slash command shown in the palette. */
export interface SlashCommand {
  /** Canonical name without the leading slash, e.g. `resume`. */
  name: string
  description: string
  /** Usage line including the slash, e.g. `/team-message <name|*> <text>`. */
  usage?: string
  aliases?: string[]
  /** Whether the command expects arguments after its name. */
  takesArgs?: boolean
  /** Candidates for the first argument token. */
  completeArgs?: (ctx: Context, prefix: string) => string[]
}

/** Teammate names, when a team is active. */
function teammates(ctx: Context): string[] {
  return ctx.get('team')?.snapshot().workers.map(worker => worker.name) ?? []
}

export const COMMANDS: SlashCommand[] = [
  {
    name: 'help',
    description: '显示快捷键与命令帮助',
    aliases: ['?'],
  },
  {
    name: 'status',
    description: '查看当前会话、模型与 token 状态',
  },
  {
    name: 'resume',
    description: '打开会话选择器，恢复历史对话',
    usage: '/resume [session-id]',
    takesArgs: true,
  },
  {
    name: 'new',
    description: '开启一个全新会话',
  },
  {
    name: 'tree',
    description: '打开会话树，从任意节点继续或编辑',
    aliases: ['branch'],
  },
  {
    name: 'clear',
    description: '重绘当前对话记录',
  },
  {
    name: 'cancel',
    description: '中止正在运行的 turn',
  },
  {
    name: 'top',
    description: '跳到对话记录的最早一条',
    aliases: ['begin'],
  },
  {
    name: 'bottom',
    description: '跳到对话记录的最新一条',
    aliases: ['latest'],
  },
  {
    name: 'compact',
    description: '手动压缩历史（生成摘要 checkpoint）',
  },
  {
    name: 'name',
    description: '设置或清除当前会话名称',
    usage: '/name [text]',
  },
  {
    name: 'export',
    description: '导出当前分支（按扩展名选择 .md/.jsonl）',
    usage: '/export [path]',
    takesArgs: true,
  },
  {
    name: 'label',
    description: '给会话树节点加标签（留空清除）',
    usage: '/label <id> [text]',
    takesArgs: true,
  },
  {
    name: 'skill',
    description: '加载一个 skill 的完整指令',
    usage: '/skill <name>',
    takesArgs: true,
    completeArgs: (ctx, prefix) => fuzzyFilter(
      ctx.get('skills')?.list().map(skill => skill.name) ?? [],
      prefix,
      value => value,
    ),
  },
  {
    name: 'tools',
    description: '列出当前注册的工具',
  },
  {
    name: 'team',
    description: '查看 teammate 团队状态',
  },
  {
    name: 'team-tasks',
    description: '查看共享任务板',
  },
  {
    name: 'team-message',
    description: '给 teammate 发消息（* 表示广播）',
    usage: '/team-message <name|*> <text>',
    takesArgs: true,
    completeArgs: (ctx, prefix) => {
      const names = teammates(ctx)
      if (names.length === 0) return []
      return fuzzyFilter(['*', ...names], prefix, value => value)
    },
  },
  {
    name: 'team-stop',
    description: '停止一个 teammate 或整个团队',
    usage: '/team-stop [name]',
    takesArgs: true,
    completeArgs: (ctx, prefix) => fuzzyFilter(teammates(ctx), prefix, value => value),
  },
  {
    name: 'exit',
    description: '退出',
    aliases: ['quit'],
  },
]

/** One row of the completion popup. */
export interface CompletionItem {
  /** Text inserted when accepted (already includes `/` and a trailing space). */
  value: string
  /** Primary label, e.g. `/resume` or a teammate name. */
  label: string
  /** Secondary description. */
  description?: string
  /** Extra hint, typically the usage arguments. */
  hint?: string
  phase: 'command' | 'argument' | 'file'
  command?: SlashCommand
}

/** Open completion menu state. */
export interface CompletionState {
  phase: 'command' | 'argument' | 'file'
  /** Token being replaced (code-unit range in the input text). */
  start: number
  end: number
  query: string
  items: CompletionItem[]
  index: number
  command?: SlashCommand
}

/** Resolve a command by name with or without the leading slash, or by alias. */
export function findCommand(token: string, commands: SlashCommand[] = COMMANDS): SlashCommand | undefined {
  const name = token.replace(/^\//, '')
  return commands.find(command => command.name === name || command.aliases?.includes(name))
}

/** Map prompt templates to slash-command descriptors. */
export function templateCommands(templates: PromptTemplate[]): SlashCommand[] {
  return templates.map(template => ({
    name: template.name,
    description: template.description,
    ...template.argumentHint ? { usage: `/${template.name} ${template.argumentHint}` } : {},
    takesArgs: Boolean(template.argumentHint),
  }))
}

export { rankCommands }

function commandItem(command: SlashCommand): CompletionItem {
  return {
    value: `/${command.name} `,
    label: `/${command.name}`,
    description: command.description,
    hint: command.usage?.slice(command.name.length + 1).trim(),
    phase: 'command',
    command,
  }
}

/**
 * Build the completion menu for `text`. Returns `undefined` when the text is
 * not a slash command, the cursor is not at the end, or there is nothing to
 * suggest (e.g. argument completion with no active team).
 */
export function completionState(
  ctx: Context,
  text: string,
  cursor = text.length,
  commands: SlashCommand[] = COMMANDS,
): CompletionState | undefined {
  if (cursor !== text.length) return undefined
  if (!text.startsWith('/')) return undefined

  const firstSpace = text.search(/\s/)
  if (firstSpace === -1) {
    const query = text.slice(1)
    const ranked = rankCommands(commands, query)
    if (ranked.length === 0) return undefined
    return {
      phase: 'command',
      start: 0,
      end: text.length,
      query,
      items: ranked.map(commandItem),
      index: 0,
    }
  }

  const command = findCommand(text.slice(1, firstSpace), commands)
  if (!command?.completeArgs) return undefined

  const rest = text.slice(firstSpace + 1)
  // Only the first argument is completed; free-form text after it closes the menu.
  if (/\s/.test(rest)) return undefined
  const values = command.completeArgs(ctx, rest)
  if (values.length === 0) return undefined
  return {
    phase: 'argument',
    start: text.length - rest.length,
    end: text.length,
    query: rest,
    items: values.map(value => ({
      value,
      label: value,
      description: value === '*' ? '广播给整个团队' : 'teammate',
      phase: 'argument',
      command,
    })),
    index: 0,
    command,
  }
}

/** Replace the completion token with the selected item. */
export function applyCompletion(
  text: string,
  cursor: number,
  state: CompletionState,
  item: CompletionItem,
): { text: string; cursor: number } {
  const before = text.slice(0, state.start)
  const after = text.slice(state.end)
  let insert = item.value
  if ((state.phase === 'argument' || state.phase === 'file') && !insert.endsWith(' ')) insert += ' '
  const next = before + insert + after
  return { text: next, cursor: before.length + insert.length }
}

/** Move the menu selection, wrapping around. */
export function moveMenu(state: CompletionState, delta: number): void {
  if (state.items.length === 0) return
  state.index = (state.index + delta + state.items.length) % state.items.length
}
