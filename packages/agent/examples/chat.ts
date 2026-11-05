/**
 * Interactive chat entry point.
 *
 *   node --import tsx packages/agent/examples/chat.ts [session-id]
 *
 * On a TTY this mounts the full-screen UI (streaming transcript, live slash
 * autocomplete, resume picker with history preview, session tree). When piped
 * it falls back to a plain REPL that prints the restored history first.
 */
import { join } from 'node:path'
import { stdin as input, stdout as output } from 'node:process'
import { createInterface } from 'node:readline/promises'
import { Context } from 'cordis'
import {
  type Agent,
  builtinTools,
  estimateContextTokens,
  expandPromptTemplate,
  loadMcpConfig,
  loadPromptTemplates,
  mountHarness,
  OpenAIAdapterPlugin,
  type Session,
  TeamService,
  USER_NAME,
  writeSessionExport,
} from '../src/index.ts'
import { clip, dim, formatTokens } from './ui/ansi.ts'
import { COMMANDS, findCommand } from './ui/commands.ts'
import {
  buildTranscript,
  buildTreeRows,
  formatUsage,
  renderPlainTranscript,
  sessionStats,
} from './ui/session-view.ts'
import { ChatApp } from './ui/app.ts'
import { Terminal } from './ui/terminal.ts'

const dir = import.meta.dirname
const args = process.argv.slice(2)
const helpRequested = args.includes('--help') || args.includes('-h')
const initialSessionId = args.find(argument => !argument.startsWith('-')) || 'cli'
const templates = loadPromptTemplates(join(process.cwd(), 'prompts'))

if (helpRequested) {
  output.write([
    'Cordis Agent — interactive chat',
    '',
    'Usage: node --import tsx packages/agent/examples/chat.ts [session-id]',
    '',
    'On a TTY: full-screen UI with streaming, slash autocomplete and session tree.',
    'When piped: plain REPL that prints restored history.',
    '',
    'Commands:',
    ...COMMANDS.map(command => `  ${(command.usage ?? `/${command.name}`).padEnd(30)} ${command.description}`),
    '',
    `Config: ${dir}/model.json + ${dir}/auth.json`,
  ].join('\n') + '\n')
  process.exit(0)
}

const ctx = new Context()
await mountHarness(ctx, {
  settings: { dir },
  sessions: { dir: `${dir}/.sessions` },
  mcp: loadMcpConfig(join(process.cwd(), 'mcp.json')),
})

await ctx.plugin(builtinTools, { cwd: process.cwd() })
await ctx.plugin(TeamService)
await ctx.plugin(OpenAIAdapterPlugin)

let agent = ctx.agents.create({ session: ctx.sessions.open(initialSessionId) })
const terminal = new Terminal(input, output)

if (terminal.isTTY) {
  const app = new ChatApp(ctx, terminal, agent)
  terminal.enter()
  terminal.onKey(key => app.handleKey(key))
  terminal.onResize(() => app.resize())
  app.start()
  await app.wait()
} else {
  await runPlain(agent)
}

await ctx.fiber.dispose()

// --- plain (non-TTY) fallback ----------------------------------------------

function plainWidth(): number {
  return Math.max(60, Math.min(110, output.columns ?? 100))
}

function printHistory(session: Session): void {
  const stats = sessionStats(session)
  if (stats.branchEvents === 0) {
    output.write(dim(`\nCordis Agent · ${agent.options.provider ?? '?'} / ${agent.options.model ?? '?'}\n`))
    return
  }
  output.write(dim(
    `\n── restored ${session.id} · ${stats.messages} messages · ${stats.turns} turns · ${stats.branchEvents} events ──\n\n`,
  ))
  const lines = renderPlainTranscript(buildTranscript(session), plainWidth())
  const tail = lines.slice(-80)
  if (tail.length < lines.length) output.write(dim(`… ${lines.length - tail.length} earlier lines\n`))
  output.write(tail.join('\n'))
  output.write('\n')
}

function printLine(text = ''): void {
  output.write(`${text}\n`)
}

async function runPlain(initial: Agent): Promise<void> {
  agent = initial
  printHistory(agent.session)
  const rl = createInterface({ input, output })
  ctx.on('agent/assistant-stream', (_agent, frame) => {
    if (frame.type === 'chunk' && frame.chunk?.type === 'text-delta') output.write(frame.chunk.text)
    if (frame.type === 'chunk' && frame.chunk?.type === 'reasoning-delta') {
      output.write(dim(frame.chunk.text))
    }
  })
  ctx.on('agent/error', (_agent, error) => {
    printLine(`\n[error] ${error instanceof Error ? error.message : String(error)}`)
  })
  output.write(dim('\nyou> '))
  try {
    for await (const raw of rl) {
      const text = raw.trim()
      if (!text) {
        output.write(dim('you> '))
        continue
      }
      if (text.startsWith('/')) {
        const exit = await runPlainCommand(text)
        if (exit) break
        output.write(dim('\nyou> '))
        continue
      }
      agent.send(text)
      await agent.whenIdle()
      output.write(dim('\nyou> '))
    }
  } finally {
    rl.close()
    output.write('\n')
  }
}

async function runPlainCommand(text: string): Promise<boolean> {
  const match = /^(\S+)(?:\s+([\s\S]*))?$/.exec(text)
  const token = match?.[1] ?? text
  const rest = (match?.[2] ?? '').trim()
  const command = findCommand(token)
  if (!command) {
    const template = templates.find(item => item.name === token.replace(/^\//, ''))
    if (template) {
      agent.send(expandPromptTemplate(template, rest))
      await agent.whenIdle()
      return false
    }
    printLine(`未知命令：${token}（输入 /help 查看命令）`)
    return false
  }
  switch (command.name) {
    case 'help':
      printLine(COMMANDS.map(item => `  ${(item.usage ?? `/${item.name}`).padEnd(30)} ${item.description}`).join('\n'))
      return false
    case 'status': {
      const stats = sessionStats(agent.session)
      const agentStats = agent.stats
      const usage = formatUsage(agentStats.usage)
      const cost = agentStats.usage.cost === undefined ? '' : ` · cost ${agentStats.usage.cost.toFixed(4)}`
      const settings = ctx.get('settings')
      const provider = agent.options.provider ?? settings?.model.provider ?? ''
      printLine([
        `session   ${agent.id}${agent.session.name() ? ` · ${agent.session.name()}` : ''}`,
        `model     ${agent.options.provider ?? '?'} / ${agent.options.model ?? '?'}`,
        ...settings ? [`profile   ${settings.loaded ? 'file/inline' : 'none'}`
          + ` · key ${settings.keySource(provider)} · base ${settings.baseURLSource(provider)}`] : [],
        `events    ${stats.events} total · ${stats.branchEvents} active branch`,
        `messages  ${stats.messages} · ${stats.turns} turns`,
        usage ? `usage     ${usage}${cost}` : 'usage     (no usage yet)',
        `activity  ${agentStats.modelCalls} calls · ${agentStats.toolCalls} tools · ${agentStats.retries} retries · ${agentStats.compactions} compactions`,
        `store     ${ctx.sessions.store?.dir ?? 'memory only'}`,
      ].join('\n'))
      return false
    }
    case 'resume': {
      if (!rest) {
        const summaries = ctx.sessions.summaries()
        if (summaries.length === 0) printLine('没有可恢复的会话')
        else {
          printLine('可用会话（/resume <id> 恢复）：')
          for (const summary of summaries) {
            printLine(`  ${summary.id.padEnd(24)} ${clip(summary.title ?? '(empty)', 60)} · ${summary.messages} msg`)
          }
        }
        return false
      }
      if (!ctx.sessions.store?.has(rest)) {
        printLine(`会话不存在：${rest}`)
        return false
      }
      agent = ctx.agents.get(rest) ?? ctx.agents.create({ session: ctx.sessions.open(rest) })
      printHistory(agent.session)
      return false
    }
    case 'new': {
      agent = ctx.agents.create({ sessionId: `cli-${Date.now().toString(36)}` })
      printLine(`新会话 ${agent.id}`)
      return false
    }
    case 'tree': {
      const rows = buildTreeRows(agent.session)
      for (const [index, row] of rows.entries()) {
        const marker = row.leaf ? '◆' : row.active ? '●' : '○'
        printLine(`  ${String(index).padStart(3)} ${row.connector}${marker} ${clip(row.label, plainWidth() - 20)}`)
      }
      printLine(dim('（plain 模式不支持交互式分支，请用 TUI 或 /resume）'))
      return false
    }
    case 'tools':
      printLine(ctx.tools.list().map(tool => `  ${tool.name} — ${clip(tool.description, 90)}`).join('\n') || '没有注册工具')
      return false
    case 'team':
      printLine(ctx.get('team')?.formatStatus() ?? 'TeamService 未挂载')
      return false
    case 'team-tasks':
      printLine(ctx.get('team')?.formatTasks() ?? 'TeamService 未挂载')
      return false
    case 'team-message': {
      const space = rest.indexOf(' ')
      if (space < 0) {
        printLine('用法：/team-message <name|*> <text>')
        return false
      }
      try {
        ctx.get('team')!.sendMessage(USER_NAME, rest.slice(0, space), rest.slice(space + 1).trim())
        printLine(`已发送给 ${rest.slice(0, space)}`)
      } catch (error) {
        printLine(`发送失败：${error instanceof Error ? error.message : String(error)}`)
      }
      return false
    }
    case 'team-stop': {
      const team = ctx.get('team')
      if (!team?.hasTeam()) {
        printLine('当前没有活动团队')
        return false
      }
      await team.shutdown(rest && rest !== 'all' ? rest : undefined)
      printLine(rest && rest !== 'all' ? `已停止 ${rest}` : '已停止团队')
      return false
    }
    case 'name':
      agent.session.setName(rest || null)
      printLine(rest ? `会话名称：${rest}` : '已清除会话名称')
      return false
    case 'export': {
      const path = rest || join(process.cwd(), `${agent.id}.md`)
      try {
        printLine(`已导出：${writeSessionExport(agent.session, path)}`)
      } catch (error) {
        printLine(`导出失败：${error instanceof Error ? error.message : String(error)}`)
      }
      return false
    }
    case 'skill': {
      const skill = ctx.get('skills')?.get(rest)
      if (!skill) {
        printLine(`未知 skill：${rest || '(empty)'}`)
        return false
      }
      agent.send([
        `Use the "${skill.name}" skill for this task.`,
        `SKILL.md: ${skill.path}`,
        '',
        skill.instructions,
      ].join('\n'))
      await agent.whenIdle()
      return false
    }
    case 'label': {
      const match = /^(\S+)(?:\s+([\s\S]*))?$/.exec(rest)
      if (!match) {
        printLine('用法：/label <node-id> [text]')
        return false
      }
      try {
        agent.session.setLabel(match[1], (match[2] ?? '').trim() || null)
        printLine(match[2] ? '标签已保存' : '标签已清除')
      } catch (error) {
        printLine(`标签失败：${error instanceof Error ? error.message : String(error)}`)
      }
      return false
    }
    case 'compact': {
      const compaction = ctx.get('compaction')
      if (!compaction || !agent.options.provider || !agent.options.model) {
        printLine('无法压缩：缺少 CompactionService 或模型配置')
        return false
      }
      const messages = agent.session.deriveMessages()
      const tokensBefore = estimateContextTokens(messages, agent.session.lastUsage()).tokens
      const entry = await compaction.compact({
        session: agent.session,
        messages,
        tokensBefore,
        provider: agent.options.provider,
        model: agent.options.model,
      })
      if (entry) {
        agent.session.append('compaction', entry)
        printLine(`已压缩：${formatTokens(tokensBefore)} → ${formatTokens(entry.tokensAfter ?? 0)} tokens`)
      } else {
        printLine('没有可压缩的历史')
      }
      return false
    }
    case 'cancel':
      agent.cancel()
      printLine('已中止')
      return false
    case 'top':
    case 'bottom':
      printLine('TUI 模式下可用；plain 模式已经打印完整历史')
      return false
    case 'clear':
      printHistory(agent.session)
      return false
    case 'exit':
    case 'quit':
      return true
    default:
      return false
  }
}
