/**
 * Full-screen chat application.
 *
 * Owns the agent binding, input editor, slash-command palette, resume/tree
 * pickers and the streaming transcript. The app never renders raw session
 * events: it projects the active branch through {@link buildTranscript}, so the
 * transcript after `/resume` is exactly the history the model will see.
 *
 * @module examples/ui/app
 */

import { join } from 'node:path'
import type { Context } from 'cordis'
import {
  type Agent,
  type BranchResult,
  estimateContextTokens,
  expandPromptTemplate,
  loadPromptTemplates,
  type PromptTemplate,
  type TeamService,
  USER_NAME,
  writeSessionExport,
} from '../../src/index.ts'
import {
  bold,
  clip,
  cyan,
  dim,
  formatTokens,
  green,
  magenta,
  padRight,
  red,
  truncateAnsi,
  visibleWidth,
  yellow,
} from './ansi.ts'
import {
  applyCompletion,
  COMMANDS,
  completionState,
  type CompletionState,
  findCommand,
  moveMenu,
  type SlashCommand,
  templateCommands,
} from './commands.ts'
import { Editor } from './editor.ts'
import { fileCompletionState, scanFiles } from './files.ts'
import { BranchPicker, SessionPicker } from './picker.ts'
import {
  buildTranscript,
  type Entry,
  formatUsage,
  renderTranscript,
  sessionStats,
  type Tone,
} from './session-view.ts'
import type { Key, Terminal } from './terminal.ts'

const FRAMES = '⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏'
const MAX_INPUT_ROWS = 6
const MAX_MENU_ITEMS = 14

interface Toast {
  text: string
  tone: Tone
  expires: number
}

type Mode = 'chat' | 'resume' | 'tree' | 'help'

/**
 * One live chat UI bound to a single agent. Switching sessions replaces the
 * agent; the backing Cordis context (services, LLM adapters, team) stays put.
 */
export class ChatApp {
  private agent: Agent
  private mode: Mode = 'chat'
  private readonly editor = new Editor()
  private readonly templates: PromptTemplate[] = loadPromptTemplates(join(process.cwd(), 'prompts'))
  private readonly files = scanFiles(process.cwd())
  private menu?: CompletionState
  private resumePicker?: SessionPicker
  private branchPicker?: BranchPicker

  private entries: Entry[] = []
  private extraEntries: Entry[] = []
  private readonly streamEntries: Entry[] = []
  private streamReasoning?: Extract<Entry, { kind: 'reasoning' }>
  private streamText?: Extract<Entry, { kind: 'assistant' }>
  private readonly pendingTools = new Map<string, { id: string; name: string; args: string; at: number }>()

  private bodyLines: string[] = []
  private transcriptDirty = true
  private transcriptWidth = 0
  private scroll = 0
  private busy?: string
  private busyFrame = 0
  private busyTimer?: NodeJS.Timeout
  private toast?: Toast
  private toastTimer?: NodeJS.Timeout
  private renderTimer?: NodeJS.Timeout
  private readonly disposers: (() => void)[] = []
  private resolveDone!: () => void
  private readonly done = new Promise<void>(resolve => (this.resolveDone = resolve))
  private disposed = false

  constructor(
    private readonly ctx: Context,
    private readonly term: Terminal,
    agent: Agent,
  ) {
    this.agent = agent
    this.entries = buildTranscript(agent.session)
    // A restored session opens at the oldest message (clamped to the top of the
    // transcript), so the whole history is visibly loaded instead of just the
    // final screenful. New sessions stay at the bottom.
    if (this.entries.length > 0) this.scroll = Number.MAX_SAFE_INTEGER
    this.editor.history = []
    this.wire()
  }

  wait(): Promise<void> {
    return this.done
  }

  /** Paint the first frame. */
  start(): void {
    this.render()
  }

  /** Repaint after a terminal resize. */
  resize(): void {
    this.term.invalidate()
    this.transcriptDirty = true
    this.render()
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.clearBusy()
    if (this.toastTimer) clearTimeout(this.toastTimer)
    if (this.renderTimer) clearTimeout(this.renderTimer)
    for (const dispose of this.disposers.splice(0)) dispose()
  }

  // --- event wiring ---------------------------------------------------------

  private wire(): void {
    const owned = (agent: Agent): boolean => agent === this.agent
    this.disposers.push(this.ctx.on('agent/step-start', agent => {
      if (!owned(agent)) return
      this.setBusy('waiting for model')
      this.scheduleRender()
    }))
    this.disposers.push(this.ctx.on('agent/assistant-stream', (agent, frame) => {
      if (owned(agent)) this.onStream(frame)
    }))
    this.disposers.push(this.ctx.on('agent/tool-call', (agent, call) => {
      if (!owned(agent)) return
      this.pendingTools.set(call.id, { id: call.id, name: call.name, args: call.arguments, at: Date.now() })
      this.setBusy(`running ${call.name}`)
      this.scheduleRender()
    }))
    this.disposers.push(this.ctx.on('agent/tool-result', (agent, block) => {
      if (!owned(agent)) return
      this.pendingTools.delete(block.id)
      this.setBusy('thinking')
      this.scheduleRender()
    }))
    this.disposers.push(this.ctx.on('agent/error', (agent, error) => {
      if (!owned(agent)) return
      this.clearBusy()
      this.extraEntries.push({ kind: 'error', text: `error: ${errorMessage(error)}` })
      this.transcriptDirty = true
      this.scrollToBottom()
    }))
    this.disposers.push(this.ctx.on('agent/turn-end', agent => {
      if (!owned(agent)) return
      this.clearBusy()
      this.pendingTools.clear()
      this.scheduleRender()
    }))
    this.disposers.push(this.ctx.on('agent/status', (agent, status) => {
      if (!owned(agent)) return
      if (status === 'idle') this.clearBusy()
    }))
    this.disposers.push(this.ctx.on('agent/compaction', agent => {
      if (!owned(agent)) return
      this.rebuild()
      this.notify('历史已压缩')
      this.scrollToBottom()
    }))
    this.disposers.push(this.ctx.on('agent/branch', agent => {
      if (owned(agent)) this.rebuild()
    }))
    this.disposers.push(this.ctx.on('agent/branch-failed', agent => {
      if (!owned(agent)) return
      this.notify('分支摘要失败，已直接切换', 'warn')
    }))
    this.disposers.push(this.ctx.on('agent/compaction-failed', agent => {
      if (!owned(agent)) return
      this.notify('自动压缩失败，已回退到截断策略', 'warn')
    }))
    this.disposers.push(this.ctx.on('team/change', () => this.scheduleRender()))
    // Any committed conversational event changes the transcript. Tool results
    // and user messages (including teammate deliveries) are the common cases.
    this.disposers.push(this.ctx.on('session/event', (session, event) => {
      if (session !== this.agent.session) return
      if (event.type === 'assistant/message') {
        this.streamEntries.length = 0
        this.streamReasoning = undefined
        this.streamText = undefined
      }
      if (
        event.type === 'user/message'
        || event.type === 'assistant/message'
        || event.type === 'tool/result'
        || event.type === 'compaction'
        || event.type === 'branch_summary'
      ) {
        this.rebuild()
        this.scheduleRender()
      }
    }))
  }

  private onStream(frame: { type: string; chunk?: { type: string; text?: string } }): void {
    if (frame.type === 'start' || frame.type === 'end') {
      if (frame.type === 'end') {
        this.streamEntries.length = 0
        this.streamReasoning = undefined
        this.streamText = undefined
      }
      this.scheduleRender()
      return
    }
    const chunk = frame.chunk
    if (chunk?.type === 'reasoning-delta') {
      this.clearBusy()
      if (!this.streamReasoning) {
        this.streamReasoning = { kind: 'reasoning', text: '', streaming: true }
        this.streamEntries.push(this.streamReasoning)
      }
      this.streamReasoning.text += chunk.text ?? ''
      this.scrollToBottom()
      this.scheduleRender()
    } else if (chunk?.type === 'text-delta') {
      this.clearBusy()
      if (!this.streamText) {
        this.streamText = { kind: 'assistant', text: '', at: Date.now() }
        this.streamEntries.push(this.streamText)
      }
      this.streamText.text += chunk.text ?? ''
      this.scrollToBottom()
      this.scheduleRender()
    }
  }

  /** Rebuild committed entries from the active branch. */
  private rebuild(): void {
    this.entries = buildTranscript(this.agent.session)
    this.transcriptDirty = true
  }

  private scrollToBottom(): void {
    this.scroll = 0
  }

  // --- input handling -------------------------------------------------------

  handleKey(key: Key): void {
    if (this.mode === 'help') {
      this.handleHelpKey(key)
      return
    }
    if (this.mode === 'resume' && this.resumePicker) {
      this.handleResumeKey(key)
      return
    }
    if (this.mode === 'tree' && this.branchPicker) {
      this.handleTreeKey(key)
      return
    }
    this.handleChatKey(key)
  }

  private handleChatKey(key: Key): void {
    // Ctrl-C: cancel a running turn, otherwise exit.
    if (key.ctrl && key.name === 'c') {
      if (this.agent.status === 'running') this.cancelTurn()
      else this.exit()
      return
    }
    if (key.ctrl && key.name === 'd') {
      if (this.editor.empty) this.exit()
      return
    }
    if (key.ctrl && key.name === 'l') {
      this.term.invalidate()
      this.transcriptDirty = true
      this.render()
      return
    }
    if (key.ctrl && key.name === 't') {
      this.openTree()
      return
    }
    if (key.name === 'escape') {
      if (this.menu) {
        this.menu = undefined
        this.render()
      } else {
        this.cancelTurn()
      }
      return
    }
    if (key.name === 'pageup') {
      this.scrollBy(this.bodyHeight())
      return
    }
    if (key.name === 'pagedown') {
      this.scrollBy(-this.bodyHeight())
      return
    }
    if ((key.ctrl || key.meta) && key.name === 'home') {
      this.scroll = Number.MAX_SAFE_INTEGER
      this.render()
      return
    }
    if ((key.ctrl || key.meta) && key.name === 'end') {
      this.scrollToBottom()
      this.render()
      return
    }
    if (key.ctrl && key.name === 'up') {
      this.scrollBy(Math.floor(this.bodyHeight() / 2))
      return
    }
    if (key.ctrl && key.name === 'down') {
      this.scrollBy(-Math.floor(this.bodyHeight() / 2))
      return
    }
    if (key.meta && (key.name === 'return' || key.name === 'enter')) {
      this.editor.newline()
      this.refreshMenu()
      this.render()
      return
    }
    if (key.ctrl && key.name === 'j') {
      this.editor.newline()
      this.refreshMenu()
      this.render()
      return
    }
    if (key.name === 'return' || key.name === 'enter') {
      if (this.menu) this.acceptMenu(true)
      else this.submit()
      return
    }
    if (key.name === 'tab') {
      if (this.menu) this.acceptMenu(false)
      return
    }
    if (this.menu) {
      if (key.name === 'up') {
        moveMenu(this.menu, -1)
        this.render()
        return
      }
      if (key.name === 'down') {
        moveMenu(this.menu, 1)
        this.render()
        return
      }
      if (key.name === 'pageup') {
        moveMenu(this.menu, -5)
        this.render()
        return
      }
      if (key.name === 'pagedown') {
        moveMenu(this.menu, 5)
        this.render()
        return
      }
    }

    if (key.name === 'up') {
      this.editor.historyPrev()
      this.refreshMenu()
      this.render()
      return
    }
    if (key.name === 'down') {
      this.editor.historyNext()
      this.refreshMenu()
      this.render()
      return
    }

    let edited = false
    if (key.name === 'backspace' || (key.ctrl && key.name === 'h')) {
      this.editor.backspace()
      edited = true
    } else if (key.name === 'delete') {
      this.editor.delete()
      edited = true
    } else if (key.name === 'left') {
      if (key.ctrl || key.meta) this.editor.wordLeft()
      else this.editor.left()
      this.refreshMenu()
      this.render()
      return
    } else if (key.name === 'right') {
      if (key.ctrl || key.meta) this.editor.wordRight()
      else this.editor.right()
      this.refreshMenu()
      this.render()
      return
    } else if (key.name === 'home' || (key.ctrl && key.name === 'a')) {
      this.editor.home()
      this.refreshMenu()
      this.render()
      return
    } else if (key.name === 'end' || (key.ctrl && key.name === 'e')) {
      this.editor.end()
      this.refreshMenu()
      this.render()
      return
    } else if (key.ctrl && key.name === 'u') {
      this.editor.killToStart()
      edited = true
    } else if (key.ctrl && key.name === 'k') {
      this.editor.killToEnd()
      edited = true
    } else if (key.ctrl && key.name === 'w') {
      this.editor.deleteWord()
      edited = true
    } else if (key.meta && key.name === 'b') {
      this.editor.wordLeft()
      this.refreshMenu()
      this.render()
      return
    } else if (key.meta && key.name === 'f') {
      this.editor.wordRight()
      this.refreshMenu()
      this.render()
      return
    } else if (isPrintable(key)) {
      this.editor.insert(key.sequence)
      edited = true
    }

    if (edited) {
      this.editor.resetHistory()
      this.refreshMenu()
      this.render()
    }
  }

  private handleHelpKey(key: Key): void {
    if (key.name === 'escape' || key.name === 'return' || key.name === 'enter'
      || (key.ctrl && key.name === 'c') || key.sequence === 'q') {
      this.mode = 'chat'
      this.term.invalidate()
      this.render()
    }
  }

  private handleResumeKey(key: Key): void {
    const picker = this.resumePicker
    if (!picker) return
    const action = picker.handleKey(key)
    if (action === 'cancel') {
      this.closePicker()
      return
    }
    if (action === 'delete-current') {
      this.notify('不能删除当前正在使用的会话，先 /new 切换', 'warn')
      this.render()
      return
    }
    if (action === 'delete') {
      const summary = picker.selected()
      if (!summary) return
      if (!this.deleteSession(summary.id)) {
        this.render()
        return
      }
      picker.forget(summary.id)
      if (picker.isEmpty()) {
        this.closePicker()
        this.notify(`已删除 ${summary.id}，没有其他可恢复会话`, 'success')
      } else {
        this.notify(`已删除 ${summary.id}`, 'success')
        this.render()
      }
      return
    }
    if (action === 'resume') {
      const summary = picker.selected()
      if (!summary) return
      this.resume(summary.id).catch(error => this.notify(`恢复失败：${errorMessage(error)}`, 'error'))
      return
    }
    this.render()
  }

  /**
   * Permanently delete one persisted session: dispose its live agent (if any),
   * remove it from the registry, and delete the JSONL log. The active session is
   * never deleted from the resume picker.
   */
  private deleteSession(id: string): boolean {
    if (id === this.agent.id) {
      this.notify('不能删除当前正在使用的会话', 'warn')
      return false
    }
    const live = this.ctx.agents.get(id)
    if (live?.status === 'running') {
      this.notify(`会话 ${id} 还有 turn 在运行，先 /cancel`, 'warn')
      return false
    }
    if (live) this.ctx.agents.delete(id)
    if (!this.ctx.sessions.delete(id)) {
      this.notify(`会话不存在或已删除：${id}`, 'error')
      return false
    }
    return true
  }

  private handleTreeKey(key: Key): void {
    const picker = this.branchPicker
    if (!picker) return
    const action = picker.handleKey(key)
    if (!action) {
      this.render()
      return
    }
    if (action === 'cancel') {
      this.closePicker()
      return
    }
    const row = picker.selected()
    if (!row) return
    if (action === 'label') {
      this.closePicker()
      if (!row.id) {
        this.notify('根节点不能加标签', 'warn')
        this.render()
        return
      }
      this.editor.setValue(`/label ${row.id} `)
      this.refreshMenu()
      this.notify('输入标签后 Enter 保存；留空清除', 'accent')
      this.render()
      return
    }
    this.closePicker()
    this.doBranch(row.id, action).catch(error => this.notify(`分支失败：${errorMessage(error)}`, 'error'))
  }

  private closePicker(): void {
    this.mode = 'chat'
    this.resumePicker = undefined
    this.branchPicker = undefined
    this.term.invalidate()
    this.render()
  }

  // --- slash menu -----------------------------------------------------------

  private get allCommands(): SlashCommand[] {
    return [...COMMANDS, ...templateCommands(this.templates)]
  }

  private refreshMenu(): void {
    const previous = this.menu
    const next = completionState(this.ctx, this.editor.text, this.editor.cursor, this.allCommands)
      ?? fileCompletionState(this.editor.text, this.editor.cursor, this.files)
    if (previous && next && previous.phase === next.phase && previous.start === next.start && previous.query === next.query) {
      next.index = Math.min(previous.index, Math.max(0, next.items.length - 1))
    }
    this.menu = next
  }

  private acceptMenu(run: boolean): void {
    const menu = this.menu
    const item = menu?.items[menu.index]
    if (!menu || !item) return
    if (item.phase === 'command') {
      const command = item.command!
      const typed = this.editor.text.replace(/^\//, '')
      const exact = typed === command.name || (command.aliases?.includes(typed) ?? false)
      if (run && (exact || !command.takesArgs)) {
        this.editor.setValue(`/${command.name}`)
        this.menu = undefined
        this.submit()
        return
      }
      const applied = applyCompletion(this.editor.text, this.editor.cursor, menu, item)
      this.editor.setValue(applied.text, applied.cursor)
      this.refreshMenu()
      this.render()
      return
    }
    const applied = applyCompletion(this.editor.text, this.editor.cursor, menu, item)
    this.editor.setValue(applied.text, applied.cursor)
    this.refreshMenu()
    this.render()
  }

  private submit(): void {
    const text = this.editor.text.trim()
    if (!text) {
      this.render()
      return
    }
    this.editor.pushHistory(text)
    this.editor.clear()
    this.menu = undefined
    this.extraEntries = []
    this.scrollToBottom()
    if (text.startsWith('/')) {
      this.runCommand(text).catch(error => this.notify(`命令失败：${errorMessage(error)}`, 'error'))
      return
    }
    this.sendPrompt(text)
  }

  private sendPrompt(text: string): void {
    this.setBusy('thinking')
    this.agent.send(text)
    this.render()
  }

  // --- commands -------------------------------------------------------------

  private async runCommand(text: string): Promise<void> {
    const match = /^(\S+)(?:\s+([\s\S]*))?$/.exec(text)
    const token = match?.[1] ?? text
    const args = (match?.[2] ?? '').trim()
    const command = findCommand(token, this.allCommands)
    if (!command) {
      this.notify(`未知命令：${token}（输入 / 查看命令）`, 'warn')
      this.render()
      return
    }
    switch (command.name) {
      case 'help':
        this.mode = 'help'
        this.term.invalidate()
        this.render()
        break
      case 'status':
        this.pushInfo(this.statusReport())
        break
      case 'resume':
        if (args) await this.resume(args)
        else this.openResume()
        break
      case 'new':
        this.newSession()
        break
      case 'tree':
        this.openTree()
        break
      case 'clear':
        this.term.invalidate()
        this.transcriptDirty = true
        this.render()
        break
      case 'cancel':
        this.cancelTurn()
        break
      case 'top':
        this.scroll = Number.MAX_SAFE_INTEGER
        this.notify('已跳到最早一条（PgDn / Ctrl-End 向下）')
        this.render()
        break
      case 'bottom':
        this.scrollToBottom()
        this.notify('已跳到最新一条')
        this.render()
        break
      case 'compact':
        await this.compact()
        break
      case 'name':
        this.agent.session.setName(args || null)
        this.notify(args ? `会话名称：${args}` : '已清除会话名称', 'success')
        this.render()
        break
      case 'label':
        this.setLabel(args)
        break
      case 'skill':
        this.loadSkill(args)
        break
      case 'export':
        this.exportSession(args)
        break
      case 'tools':
        this.pushInfo(this.toolsReport())
        break
      case 'team':
        this.pushInfo(this.team()?.formatStatus() ?? 'TeamService 未挂载')
        break
      case 'team-tasks':
        this.pushInfo(this.team()?.formatTasks() ?? 'TeamService 未挂载')
        break
      case 'team-message':
        this.sendTeamMessage(args)
        break
      case 'team-stop':
        await this.stopTeam(args)
        break
      case 'exit':
      case 'quit':
        this.exit()
        break
    }
    const template = this.templates.find(item => item.name === command.name)
    if (template) this.sendPrompt(expandPromptTemplate(template, args))
  }

  private setLabel(args: string): void {
    const match = /^(\S+)(?:\s+([\s\S]*))?$/.exec(args)
    if (!match) {
      this.notify('用法：/label <node-id> [text]', 'warn')
      this.render()
      return
    }
    try {
      this.agent.session.setLabel(match[1], (match[2] ?? '').trim() || null)
      this.notify(match[2] ? '标签已保存' : '标签已清除', 'success')
    } catch (error) {
      this.notify(`标签失败：${errorMessage(error)}`, 'error')
    }
    this.render()
  }

  private loadSkill(name: string): void {
    const skill = this.ctx.get('skills')?.get(name)
    if (!skill) {
      this.notify(`未知 skill：${name || '(empty)'}`, 'warn')
      this.render()
      return
    }
    this.sendPrompt([
      `Use the "${skill.name}" skill for this task.`,
      `SKILL.md: ${skill.path}`,
      '',
      skill.instructions,
    ].join('\n'))
  }

  private exportSession(args: string): void {
    const path = args || join(process.cwd(), `${this.agent.id}.md`)
    try {
      const written = writeSessionExport(this.agent.session, path)
      this.notify(`已导出：${written}`, 'success')
    } catch (error) {
      this.notify(`导出失败：${errorMessage(error)}`, 'error')
    }
    this.render()
  }

  private pushInfo(text: string, tone: Tone = 'dim'): void {
    this.extraEntries.push({ kind: 'info', text, tone })
    this.transcriptDirty = true
    this.scrollToBottom()
    this.render()
  }

  private statusReport(): string {
    const agent = this.agent
    const stats = sessionStats(agent.session)
    const agentStats = agent.stats
    const usage = formatUsage(agentStats.usage)
    const cost = agentStats.usage.cost === undefined ? '' : ` · cost ${agentStats.usage.cost.toFixed(4)}`
    const settings = this.ctx.get('settings')
    const provider = agent.options.provider ?? settings?.model.provider ?? ''
    const lines = [
      `session   ${agent.id}${agent.session.name() ? ` · ${agent.session.name()}` : ''}`,
      `model     ${agent.options.provider ?? '?'} / ${agent.options.model ?? '?'}`,
      ...settings ? [`profile   ${settings.loaded ? 'file/inline' : 'none'}`
        + ` · key ${settings.keySource(provider)} · base ${settings.baseURLSource(provider)}`] : [],
      `context   ${agent.options.contextWindow ? formatTokens(agent.options.contextWindow) : '?'} window`
        + (agent.options.maxTokens ? ` · max ${formatTokens(agent.options.maxTokens)} output` : ''),
      `events    ${stats.events} total · ${stats.branchEvents} on active branch`,
      `messages  ${stats.messages} · ${stats.userMessages} user · ${stats.turns} turns`,
      usage ? `usage     ${usage}${cost}` : 'usage     (no usage yet)',
      `activity  ${agentStats.modelCalls} calls · ${agentStats.toolCalls} tools · ${agentStats.retries} retries · ${agentStats.compactions} compactions`,
      `store     ${this.ctx.sessions.store?.dir ?? 'memory only'}`,
    ]
    const team = this.team()
    if (team?.hasTeam()) lines.push(`team      ${clip(team.formatStatus().replace(/\n/g, ' '), 160)}`)
    return lines.join('\n')
  }

  private toolsReport(): string {
    const tools = this.ctx.tools.list()
    if (tools.length === 0) return '没有注册工具'
    return tools
      .map(tool => `• ${tool.name} — ${clip(tool.description.replace(/\s+/g, ' '), 100)}`)
      .join('\n')
  }

  private sendTeamMessage(args: string): void {
    const space = args.indexOf(' ')
    if (space < 0) {
      this.pushInfo('用法：/team-message <name|*> <text>', 'warn')
      return
    }
    const recipient = args.slice(0, space)
    const content = args.slice(space + 1).trim()
    if (!content) {
      this.pushInfo('用法：/team-message <name|*> <text>', 'warn')
      return
    }
    try {
      this.team()!.sendMessage(USER_NAME, recipient, content)
      this.notify(`已发送给 ${recipient}`, 'accent')
    } catch (error) {
      this.notify(`发送失败：${errorMessage(error)}`, 'error')
    }
    this.render()
  }

  private async stopTeam(name: string): Promise<void> {
    const team = this.team()
    if (!team?.hasTeam()) {
      this.notify('当前没有活动团队', 'warn')
      this.render()
      return
    }
    try {
      await team.shutdown(name && name !== 'all' ? name : undefined)
      this.notify(name && name !== 'all' ? `已停止 ${name}` : '已停止团队', 'accent')
    } catch (error) {
      this.notify(`停止失败：${errorMessage(error)}`, 'error')
    }
    this.render()
  }

  private async compact(): Promise<void> {
    const compaction = this.ctx.get('compaction')
    if (!compaction) {
      this.notify('CompactionService 未挂载', 'warn')
      this.render()
      return
    }
    if (this.agent.status === 'running') {
      this.notify('当前 turn 仍在运行，先 /cancel', 'warn')
      this.render()
      return
    }
    const provider = this.agent.options.provider
    const model = this.agent.options.model
    if (!provider || !model) {
      this.notify('缺少 provider/model 配置', 'error')
      this.render()
      return
    }
    this.setBusy('compacting history')
    this.render()
    try {
      const messages = this.agent.session.deriveMessages()
      const tokensBefore = estimateContextTokens(messages, this.agent.session.lastUsage()).tokens
      const entry = await compaction.compact({
        session: this.agent.session,
        messages,
        tokensBefore,
        provider,
        model,
      })
      if (entry) {
        this.agent.session.append('compaction', entry)
        this.rebuild()
        this.notify(`已压缩：${formatTokens(tokensBefore)} → ${formatTokens(entry.tokensAfter ?? 0)} tokens`, 'success')
      } else {
        this.notify('没有可压缩的历史', 'warn')
      }
    } catch (error) {
      this.notify(`压缩失败：${errorMessage(error)}`, 'error')
    } finally {
      this.clearBusy()
      this.scrollToBottom()
      this.render()
    }
  }

  private cancelTurn(): void {
    if (this.agent.status !== 'running') return
    this.agent.cancel()
    this.clearBusy()
    this.pendingTools.clear()
    this.notify('已中止当前 turn', 'warn')
    this.render()
  }

  private newSession(): void {
    if (this.agent.status === 'running') {
      this.notify('当前 turn 仍在运行，先 /cancel', 'warn')
      this.render()
      return
    }
    this.stopTeamForSwitch()
    this.agent = this.ctx.agents.create({ sessionId: `cli-${Date.now().toString(36)}` })
    this.entries = []
    this.extraEntries = []
    this.clearStream()
    this.resetView()
    this.notify(`新会话 ${this.agent.id}`, 'accent')
    this.scrollToBottom()
    this.render()
  }

  private openResume(): void {
    const summaries = this.ctx.sessions.summaries()
    if (summaries.length === 0) {
      this.notify('没有可恢复的持久化会话', 'warn')
      this.render()
      return
    }
    this.resumePicker = new SessionPicker(this.ctx, this.agent.id, summaries)
    this.mode = 'resume'
    this.term.invalidate()
    this.render()
  }

  private async resume(id: string): Promise<void> {
    if (this.agent.status === 'running') {
      this.notify('当前 turn 仍在运行，先 /cancel', 'warn')
      this.render()
      return
    }
    if (!this.ctx.sessions.store?.has(id)) {
      this.notify(`会话不存在：${id}`, 'error')
      this.render()
      return
    }
    this.stopTeamForSwitch()
    const existing = this.ctx.agents.get(id)
    this.agent = existing ?? this.ctx.agents.create({ session: this.ctx.sessions.open(id) })
    this.entries = buildTranscript(this.agent.session)
    this.extraEntries = []
    this.clearStream()
    this.pendingTools.clear()
    this.resetView()
    this.mode = 'chat'
    this.resumePicker = undefined
    const stats = sessionStats(this.agent.session)
    this.notify(
      `已恢复 ${id} · ${stats.messages} 条消息 · 从最早消息开始（Ctrl-End 到底部）`,
      'success',
    )
    // Show the beginning of the restored branch; the clamp in render() turns
    // this into the exact top offset once the transcript height is known.
    this.scroll = Number.MAX_SAFE_INTEGER
    this.term.invalidate()
    this.render()
  }

  private openTree(): void {
    this.branchPicker = new BranchPicker(this.agent.session)
    this.mode = 'tree'
    this.term.invalidate()
    this.render()
  }

  private async doBranch(id: string | null, action: 'continue' | 'edit' | 'summary'): Promise<void> {
    if (this.agent.status === 'running') {
      this.notify('等当前 turn 结束再分支', 'warn')
      this.render()
      return
    }
    const mode = action === 'edit' ? 'edit' : 'continue'
    if (action === 'summary') this.setBusy('summarizing branch')
    this.render()
    try {
      const result: BranchResult = await this.agent.branchFrom(id, { mode, summarize: action === 'summary' })
      this.rebuild()
      if (result.editorText !== undefined) {
        this.editor.setValue(result.editorText)
        this.refreshMenu()
      }
      if (action === 'edit') this.notify('已回填消息，Enter 重新发送', 'accent')
      else if (action === 'summary') this.notify('已带摘要切换分支', 'accent')
      else this.notify('已切换分支，继续对话即可', 'accent')
      this.scrollToBottom()
    } catch (error) {
      this.notify(`分支失败：${errorMessage(error)}`, 'error')
    } finally {
      this.clearBusy()
      this.render()
    }
  }

  private stopTeamForSwitch(): void {
    const team = this.team()
    if (team?.hasTeam()) team.shutdown().catch(() => {})
  }

  private resetView(): void {
    this.transcriptDirty = true
    this.scroll = 0
    this.bodyLines = []
  }

  private clearStream(): void {
    this.streamEntries.length = 0
    this.streamReasoning = undefined
    this.streamText = undefined
  }

  private team(): TeamService | undefined {
    return this.ctx.get('team')
  }

  private exit(): void {
    this.dispose()
    this.term.leave()
    this.resolveDone()
  }

  // --- rendering ------------------------------------------------------------

  private bodyHeight(menuHeight = this.menuHeight(), inputHeight = this.inputHeight()): number {
    return Math.max(1, this.term.rows - 1 - inputHeight - menuHeight)
  }

  private inputHeight(): number {
    return this.editor.render(Math.max(1, this.term.width - 2), MAX_INPUT_ROWS).lines.length
  }

  private menuLimit(): number {
    return Math.max(3, Math.min(MAX_MENU_ITEMS, this.term.rows - 8))
  }

  private menuHeight(): number {
    if (!this.menu || this.menu.items.length === 0) return 0
    return Math.min(this.menuLimit(), this.menu.items.length) + 1
  }

  private scrollBy(delta: number): void {
    this.scroll = Math.max(0, this.scroll + delta)
    this.render()
  }

  private scheduleRender(): void {
    if (this.renderTimer || this.disposed) return
    this.renderTimer = setTimeout(() => {
      this.renderTimer = undefined
      this.render()
    }, 16)
  }

  private setBusy(label: string): void {
    this.busy = label
    if (this.busyTimer) return
    this.busyTimer = setInterval(() => {
      this.busyFrame += 1
      this.render()
    }, 100)
  }

  private clearBusy(): void {
    this.busy = undefined
    if (this.busyTimer) {
      clearInterval(this.busyTimer)
      this.busyTimer = undefined
    }
  }

  private notify(text: string, tone: Tone = 'dim'): void {
    this.toast = { text, tone, expires: Date.now() + 4000 }
    if (this.toastTimer) clearTimeout(this.toastTimer)
    this.toastTimer = setTimeout(() => {
      this.toast = undefined
      this.scheduleRender()
    }, 4000)
    this.scheduleRender()
  }

  /** Committed transcript lines, cached until entries or width change. */
  private committedLines(width: number): string[] {
    if (!this.transcriptDirty && this.transcriptWidth === width) return this.bodyLines
    this.transcriptWidth = width
    this.transcriptDirty = false
    this.bodyLines = renderTranscript([...this.entries, ...this.extraEntries], width)
    return this.bodyLines
  }

  private tailLines(width: number): string[] {
    const tail: Entry[] = [...this.streamEntries]
    for (const pending of this.pendingTools.values()) {
      const committed = this.entries.some(entry => entry.kind === 'tool' && entry.id === pending.id)
      if (committed) continue
      tail.push({
        kind: 'tool',
        id: pending.id,
        name: pending.name,
        args: pending.args,
        content: 'running…',
        elapsedMs: Date.now() - pending.at,
      })
    }
    return tail.length === 0 ? [] : renderTranscript(tail, width)
  }

  private render(): void {
    if (this.disposed) return
    const width = this.term.width
    const rows = this.term.rows
    if (this.mode === 'help') {
      this.renderHelp(width, rows)
      return
    }
    if (this.mode === 'resume' && this.resumePicker) {
      const view = this.resumePicker.render(width, rows - 1)
      this.paint(view.lines, view.hint)
      return
    }
    if (this.mode === 'tree' && this.branchPicker) {
      const view = this.branchPicker.render(width, rows - 1)
      this.paint(view.lines, view.hint)
      return
    }
    this.renderChat(width, rows)
  }

  /** Paint a modal body followed by a single hint/status row. */
  private paint(lines: string[], hint: string): void {
    const rows = this.term.rows
    const width = this.term.width
    const body = lines.slice(0, rows - 1)
    while (body.length < rows - 1) body.push('')
    // Toasts stay visible inside modals instead of being hidden behind the
    // picker's key hints.
    if (this.toast && this.toast.expires > Date.now()) {
      body.push(toneColor(this.toast.tone)(clip(this.toast.text, width)))
    } else {
      body.push(dim(clip(hint, width)))
    }
    this.term.render(body)
  }

  private renderChat(width: number, rows: number): void {
    const menuHeight = this.menuHeight()
    const input = this.editor.render(Math.max(1, width - 2), MAX_INPUT_ROWS)
    const bodyHeight = Math.max(1, rows - 1 - menuHeight - input.lines.length)
    const committed = this.committedLines(width)
    const tail = this.tailLines(width)
    const body = tail.length > 0 ? [...committed, '', ...tail] : committed
    const maxScroll = Math.max(0, body.length - bodyHeight)
    this.scroll = Math.max(0, Math.min(this.scroll, maxScroll))
    const end = Math.max(0, body.length - this.scroll)
    const start = Math.max(0, end - bodyHeight)
    const lines: string[] = body.slice(start, end)
    while (lines.length < bodyHeight) lines.push('')

    if (body.length === 0) {
      lines.splice(0, lines.length, ...this.welcome(width, bodyHeight).slice(0, bodyHeight))
    }

    const inputStart = lines.length
    input.lines.forEach((line, index) => {
      lines.push(`${index === 0 ? cyan('❯') : ' '} ${line}`)
    })

    if (this.menu) lines.push(...this.renderMenu(width))
    lines.push(this.statusLine(width))
    lines.length = rows

    const cursorRow = inputStart + input.cursor.row
    const cursor = { row: cursorRow, col: 2 + input.cursor.col }
    this.term.render(lines, cursor)
  }

  private renderMenu(width: number): string[] {
    const menu = this.menu!
    const lines: string[] = []
    const visible = Math.min(this.menuLimit(), menu.items.length)
    const offset = Math.max(0, Math.min(menu.index - Math.floor(visible / 2), menu.items.length - visible))
    const label = menu.phase === 'command' ? 'commands' : menu.phase === 'file' ? 'files' : 'arguments'
    lines.push(dim(`  ${label} ${menu.items.length}${offset > 0 ? ` · ${offset}↑` : ''}`))
    const labelWidth = Math.max(10, Math.min(18, width - 5))
    for (let row = offset; row < offset + visible; row++) {
      const item = menu.items[row]!
      const selected = row === menu.index
      const name = padRight(cyan(item.label), labelWidth)
      const hint = item.hint ? ` ${dim(item.hint)}` : ''
      const description = item.description ? ` ${dim(clip(item.description + hint, Math.max(0, width - labelWidth - 3)))}` : ''
      const line = `  ${selected ? bold(name) : name}${description}`
      lines.push(selected ? `\x1b[7m${truncateAnsi(line, width)}\x1b[0m` : line)
    }
    return lines
  }

  private statusLine(width: number): string {
    const now = Date.now()
    if (this.toast && this.toast.expires <= now) this.toast = undefined
    let left: string
    if (this.busy) {
      left = yellow(`${FRAMES[this.busyFrame % FRAMES.length]} ${this.busy}`)
    } else if (this.toast) {
      left = toneColor(this.toast.tone)(this.toast.text)
    } else if (this.scroll > 0) {
      left = yellow('↓ 下方还有更新内容 · PgDn 向下 · Ctrl-End 到底部')
    } else {
      left = dim('/:命令 · Tab 补全 · Ctrl-T 树 · PgUp 滚动 · Esc 取消')
    }

    const stats = sessionStats(this.agent.session)
    const usage = formatUsage(this.agent.stats.usage)
    const team = this.team()
    let teamText = ''
    if (team?.hasTeam()) {
      const snapshot = team.snapshot()
      const working = snapshot.workers.filter(worker => worker.status === 'working').length
      const done = snapshot.tasks.filter(task => task.status === 'completed').length
      teamText = `⚑ ${working}/${snapshot.workers.length} · ${done}/${snapshot.tasks.length} `
    }
    const scroll = this.scroll > 0 ? `↓${this.scroll}` : ''
    // Keep the left hints intact and drop low-priority right segments when the
    // terminal is narrow: [team] model · messages · tokens · scroll · session.
    const segments = [
      `${teamText}${this.agent.options.model ?? '?'}`,
      `${stats.messages}msg`,
      ...usage ? [usage] : [],
      ...scroll ? [scroll] : [],
      clip(this.agent.id, 14),
    ]
    while (segments.length > 1 && visibleWidth(left) + 1 + visibleWidth(segments.join(' · ')) > width) {
      segments.pop()
    }
    const right = dim(segments.join(' · '))
    const gap = Math.max(1, width - visibleWidth(left) - visibleWidth(right))
    return clip(`${left}${' '.repeat(gap)}${right}`, width)
  }

  private welcome(width: number, height: number): string[] {
    const agent = this.agent
    const model = `${agent.options.provider ?? '?'} / ${agent.options.model ?? '?'}`
    const inner = Math.max(24, Math.min(width - 4, 72))
    const title = 'Cordis Agent'
    const lines = [
      cyan('╭' + '─'.repeat(inner - 2) + '╮'),
      `${cyan('│')} ${bold(title)}${' '.repeat(Math.max(0, inner - 3 - title.length))}${cyan('│')}`,
      `${cyan('│')} ${dim(clip(model, inner - 4))}${' '.repeat(Math.max(0, inner - 3 - visibleWidth(clip(model, inner - 4))))}${cyan('│')}`,
      `${cyan('│')} ${dim('输入问题开始；输入 / 查看命令')}${' '.repeat(Math.max(0, inner - 3 - visibleWidth('输入问题开始；输入 / 查看命令')))}${cyan('│')}`,
      cyan('╰' + '─'.repeat(inner - 2) + '╯'),
    ]
    const top = Math.max(0, Math.floor((height - lines.length) / 2))
    return [...Array.from({ length: top }, () => ''), ...lines]
  }

  private renderHelp(width: number, rows: number): void {
    const lines: string[] = [bold(cyan('Cordis Agent · 帮助')), '']
    const commandLines = COMMANDS.map(command =>
      `  ${cyan(`/${command.name}`.padEnd(16))} ${dim(command.description)}`,
    )
    const keyLines = [
      ['Enter', '发送；菜单打开时执行选中的命令'],
      ['Tab', '补全命令、参数或文件'],
      ['@', '文件补全，插入相对路径'],
      ['↑ / ↓', '输入历史；菜单打开时选择候选项'],
      ['Alt+Enter', '输入换行'],
      ['Esc', '关闭菜单 / 中止当前 turn'],
      ['Ctrl-T', '打开会话树（分支、编辑、摘要）'],
      ['PgUp / PgDn', '滚动对话记录'],
      ['Ctrl-Home/End', '跳到记录顶部 / 底部'],
      ['Ctrl-C', '中止 turn；空闲时退出'],
      ['Ctrl-D', '会话选择器中删除会话；输入为空时退出'],
      ['y / n', '确认 / 取消删除会话'],
      ['Ctrl-U / Ctrl-K', '删除到行首 / 行尾'],
      ['Ctrl-W', '删除前一个词'],
    ].map(([key, description]) => `  ${yellow(key!.padEnd(16))} ${dim(description!)}`)
    if (width >= 100) {
      const leftWidth = Math.max(...commandLines.map(line => visibleWidth(line))) + 2
      const total = Math.max(commandLines.length, keyLines.length)
      lines.push(`${bold('命令')}${' '.repeat(Math.max(0, leftWidth - 2))}${bold('按键')}`)
      for (let index = 0; index < total; index++) {
        const left = padRight(commandLines[index] ?? '', leftWidth)
        lines.push(`${left}${keyLines[index] ?? ''}`)
      }
    } else {
      lines.push(bold('命令'), ...commandLines, '', bold('按键'), ...keyLines)
    }
    lines.push('', dim('按 Esc / Enter / q 关闭'))
    const body = lines.slice(0, rows - 1)
    while (body.length < rows - 1) body.push('')
    body.push(dim('帮助 · Esc 关闭'))
    this.term.render(body)
  }
}

function isPrintable(key: Key): boolean {
  if (key.ctrl || key.meta) return false
  if (!key.sequence) return false
  if (key.name === 'space') return true
  if (key.name && key.name.length > 1) return false
  return true
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function toneColor(tone: Tone): (text: string) => string {
  switch (tone) {
    case 'accent': return magenta
    case 'warn': return yellow
    case 'error': return red
    case 'success': return green
    case 'dim': return dim
    default: return (text: string) => text
  }
}
