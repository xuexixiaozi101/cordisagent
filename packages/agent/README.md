# @cordisjs/plugin-agent

A composable agent loop for [cordis](../core/README.md), modeled after the
[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) `agent-loop`:
one agent owns one append-only session, and each turn drives model requests,
streamed responses, tool execution, and durable history.

Everything is a plugin. The loop talks to capabilities through services and
typed events, so providers, tools, policy, and persistence are all replaceable.

## Status

This is a working DeepSeek/OpenAI-compatible agent runtime with a default
coding prompt, `AGENTS.md` discovery, durably persisted branches, overflow
recovery, `@file` completion, prompt templates, and session export. It is not
a finished Pi-equivalent product. See
[docs/COMPLETENESS.md](docs/COMPLETENESS.md) for the capability matrix,
target-B acceptance checklist, and known gaps.

## Services

| Service | `ctx` key | Owns |
|---|---|---|
| `LlmService` | `ctx.llm` | Provider route → adapter registry and the streaming seam |
| `ToolsService` | `ctx.tools` | Tool registry, model schemas, guarded dispatch |
| `SettingsService` | `ctx.settings` | `model.json` / `auth.json` loading |
| `SystemPromptService` | `ctx.systemPrompt` | Ordered prompt sections |
| `SessionService` | `ctx.sessions` | Session registry plus optional JSONL persistence |
| `CompactionService` | `ctx.compaction` | LLM history summarization and the compaction threshold |
| `TeamService` | `ctx.team` | Persistent teammate workers, shared task board, message router |
| `AgentService` | `ctx.agents` | Agent factory and registry |

## Quick start

```ts
import { Context } from 'cordis'
import { mountHarness, OpenAIAdapterPlugin } from '@cordisjs/plugin-agent'

const ctx = new Context()
await mountHarness(ctx, {
  settings: { dir: './examples/agent' }, // model.json + auth.json
  sessions: { dir: './.sessions' },      // JSONL persistence
})
await ctx.plugin(OpenAIAdapterPlugin)    // reads baseURL/apiKey from settings

const agent = ctx.agents.create({})       // provider/model from model.json
agent.send('hello')
await agent.whenIdle()
console.log(agent.session.deriveMessages())
```

Run the bundled examples:

```sh
cp packages/agent/examples/auth.example.json packages/agent/examples/auth.json
$EDITOR packages/agent/examples/auth.json          # fill in your API key

# one-shot
node --import tsx packages/agent/examples/run.ts "What time is it?"

# interactive chat (keeps one persisted session across runs)
node --import tsx packages/agent/examples/chat.ts
# or from the repo root:
yarn agent
# commands: /tree /resume /new /clear /cancel /top /bottom /compact /status /tools
#           /name /export /label /skill <name> /help /exit /team /team-tasks
#           /team-message <n> /team-stop [name]
# type @path for fuzzy file completion
# Ctrl-T opens the branch picker; Esc aborts the running turn
```

The chat view is a full-screen terminal UI. Model output streams as styled
markdown with fenced code blocks, reasoning inside a dim `💭` block, and each
tool call/result gets a `⚙` box with elapsed time. The input line has:

- **live slash completion** — typing `/` opens a fuzzy-filtered command palette
  with descriptions and usage; `Tab` completes, `Enter` runs (or fills required
  arguments), `↑`/`↓` select.
- **`@file` completion** — typing `@` opens a fuzzy file picker rooted at cwd;
  `Tab` inserts the relative path. The model reads it with the normal `read` tool.
- **argument completion** — `/team-message` and `/team-stop` suggest teammate
  names from the active team.
- **CJK-aware editing** — correct cursor movement over Chinese/emoji, word
  moves (`Ctrl-Left/Right`), kill shortcuts (`Ctrl-U/K/W`), input history and
  `Alt+Enter` for a newline.
- **scrolling** — `PgUp`/`PgDn`, `Ctrl-Up`/`Ctrl-Down` (half page),
  `Ctrl-Home`/`Ctrl-End` (top/bottom), plus `/top` and `/bottom`. When scrolled
  up, the status bar shows how many lines remain below; token usage and the
  active team stay on the right.

`↑`/`↓` walk input history, `PgUp`/`PgDn` scroll, and `Ctrl-T` (or `/tree`)
opens a cursor-driven **session tree**:

```text
○ ↺ start of conversation
● 👤 help me refactor this module
● 🤖 sure, here is a plan
├─ ● 👤 actually use a class instead
│  ◆ 🤖 here is the class version      ← current leaf
└─ ○ 👤 instead just write tests
   ○ 🤖 here are tests
```

`●` marks the active branch, `◆` the current leaf, `○` other branches, and the
`├─`/`└─`/`│` connectors show where branches split. On a selected node:

- `Enter` — **continue from here**, keeping that node and everything before it.
  Selecting an assistant answer keeps the answer, so you can keep chatting from
  it (tool exchanges are kept whole).
- `e` — edit a user message: move the leaf to its parent and load the text into
  the input for editing and resending.
- `s` — continue as above, but first summarize the abandoned path with the model
  and attach the summary (branch + summary).
- `Esc` — cancel.

`/resume` opens a searchable session picker. The list is shown next to a live
preview panel containing the first user message and the most recent turns, and
selecting a session rebuilds **the whole active branch** — not just the last
message — before the next request. A restored session opens at the **oldest**
message so the full history is visible immediately (the status bar shows
`↓N` lines below); `Ctrl-End` or `/bottom` jumps to the newest message, and the
next prompt automatically scrolls back to the bottom.

Inside the picker, `Ctrl-D` (or the `Delete` key) starts a delete confirmation
for the selected session (`y`/`Enter` confirms, `n`/`Esc` cancels). Deletion
disposes any live agent for that session, removes it from the registry, and
deletes its `.jsonl` log from `sessions.dir`; it cannot be undone. The session
currently in use is protected — start a new one with `/new` first if you want to
delete it. Piped (non-TTY) runs fall back to a plain REPL that prints the
restored history first.

The UI lives in `packages/agent/examples/ui/` (`app.ts`, `terminal.ts`,
`editor.ts`, `commands.ts`, `picker.ts`, `session-view.ts`, `markdown.ts`);
`examples/tui.ts` is a compatibility re-export for older imports.

Mount the services individually (`ctx.plugin(LlmService)`, …) or use
`agentHarness` for a declarative/YAML composition. `agentHarness` mounts
`CompactionService` and the default `codingPrompt` too; mount the services on
their own to opt out of summarization/prompt injection, or pass
`codingPrompt: false`.

## Configuration files

`SettingsService` reads a directory (default `process.cwd()`):

`model.json` — the model profile:

```json
{
  "provider": "deepseek",
  "model": "deepseek-chat",
  "baseURL": "https://api.deepseek.com/v1",
  "contextWindow": 65536,
  "maxTokens": 8192,
  "temperature": 0.7,
  "requestTimeoutMs": 300000
}
```

It also accepts `{ "default": "<model id>", "models": [ ... ] }` to select one
of several profiles. An optional `pricing` object (`inputPerMillion`,
`outputPerMillion`, `cacheReadPerMillion`, `cacheWritePerMillion`) powers
`agent.stats.usage.cost`; it never changes the request.

`auth.json` — provider → credential (`apiKey` is normalized to the `*`
fallback):

```json
{ "deepseek": "sk-...", "openai": "sk-..." }
```

Key lookup order is exact provider name, then `*`, then `default`, then
`DEEPSEEK_API_KEY` / `<PROVIDER>_API_KEY`, then a lone credential. A single
stored key therefore works even when its name does not match `model.json`'s
`provider`. `baseURL` falls back to `DEEPSEEK_BASE_URL` /
`<PROVIDER>_BASE_URL`, then the built-in DeepSeek/OpenAI endpoint.

Missing files fall back to inline plugin config, so tests and embedders need no
disk. `ctx.settings.requireModel()` and `ctx.agents.create()` validate context
and output limits, failing loudly on nonsensical values.

## Prompt and project context

`agentHarness` / `mountHarness` mount `codingPrompt` by default. It contributes:

- a coding preamble with read-before-edit and verification rules;
- the working directory, platform, and Node version;
- `AGENTS.md` files discovered from the git root down to the working directory.

Set `codingPrompt: false` to opt out, or pass
`codingPrompt: { cwd, contextFiles }` to control discovery.

## Prompt templates

Markdown files in `./prompts/` become slash commands. A template may have
frontmatter and shell-like arguments:

```markdown
---
description: Review the staged diff
argument-hint: "[focus]"
---
Review the staged changes with focus on ${1:-correctness}.
```

`/review security` expands to the template body. Supported placeholders:
`$1`…`$9`, `$@`/`$ARGUMENTS`, `${1:-default}`, `${@:N}`, and `${@:N:L}`.
Templates are loaded when the chat app starts; restart after editing them.

## Skills

Directories under `./skills/` (and `./.agents/skills/`) containing `SKILL.md`
are advertised by name/description/path in the system prompt. Full instructions
stay on disk until needed. `/skill <name>` loads a skill explicitly; the model
can also `read` the listed path when a task matches.

```text
skills/pdf-tools/SKILL.md
---
name: pdf-tools
description: Extract text and tables from PDFs
---
Read references/formats.md first.
```

`SkillsService` is mounted by the harness; pass `skills: false` or
`skills: { dirs }` to control it.

## MCP

`mcpServers` starts stdio MCP servers and registers their tools as
`mcp__<server>__<tool>`. It performs `initialize`, `tools/list`, and
`tools/call`; server stderr is ignored and tool results are flattened to text.

```json
{
  "servers": [
    { "name": "fs", "command": "npx", "args": ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"] }
  ]
}
```

Load it with `mcp: loadMcpConfig('./mcp.json')` in `mountHarness`, or mount
`mcpServers` directly. The bundled examples read `./mcp.json` if present.
Only the stdio transport is implemented; remote/SSE MCP servers are not.

## OpenAI-compatible adapter

`OpenAIAdapter` speaks the streaming chat-completions protocol and works with
OpenAI, DeepSeek, and compatible gateways. Register it by plugin
(`OpenAIAdapterPlugin`) or directly:

```ts
ctx.llm.register('deepseek', new OpenAIAdapter({ baseURL, apiKey }))
```

`baseURL` and `apiKey` resolve from `ctx.settings` when omitted. `fetch` is
injectable for tests.

## Built-in tools

`builtinTools` registers `get_time`, `read`, `write`, `edit`, `bash`, `grep`,
`find`, and `ls`, rooted at a working directory:

```ts
await ctx.plugin(builtinTools, { cwd: process.cwd() })
```

| Tool | Purpose |
|---|---|
| `get_time` | Current time with `timezone` (IANA) and `format` (`iso`/`epoch`). |
| `read` | Read a UTF-8 file as numbered lines (`offset`, `limit`); reports the total and truncation, and rejects binary or oversized files. |
| `write` | Write a file in `overwrite`/`append` mode, with `createOnly` and `backup`; overwriting an existing file returns a diff. |
| `edit` | Replace exact text (`replaceAll`) or a `regex`, and return a diff. |
| `bash` | Run a shell command with `cwd`/`timeout`/`stdin`/`env`; streams output into bounded buffers and returns `exitCode`, stdout, and stderr separately. |
| `grep` | Regex search with `glob`, `ignoreCase`, `invert`, `contextBefore`/`contextAfter`, `countOnly`, and `filesOnly`. |
| `find` | Find `f`/`d` entries by glob, e.g. `**/*.ts`, sorted with a total. |
| `ls` | List entries with permissions, human sizes, and mtime; supports `recursive`, `all`, `sort`, and `maxResults`. |

Relative paths resolve against `cwd`; every file tool also accepts a per-call
`cwd` to override it (file-tool output is then relative to that directory).
`write`/`edit` are serialized per resolved path by a `FileMutationQueue`, so
concurrent tool calls cannot interleave a read-modify-write cycle in one process.
On POSIX, `bash` runs in its own process group and timeout/abort kills the group;
Windows uses `taskkill /T /F`.
`grep`, `find`, and recursive `ls` skip `node_modules` and `.git`. Every tool
rejects unknown parameters rather than ignoring them.
`createBuiltinTools(config)` returns the definitions when you want to register
them selectively, and the config caps read size, read lines, read file size, and
bash timeout/output.

### Tool output limits

Tool output is bounded before it enters the model context, modeled on Pi:

- `read`, `grep`, `find`, and `ls` keep the **head** (first lines) and report
  the truncation; `bash` keeps the **tail** (last lines), where errors and final
  results live. Both apply a line cap and a byte cap, whichever is hit first.
- When `bash` output exceeds `bashMaxOutputLines` (default 2000) or
  `bashMaxOutputBytes` (default 50 KiB), the model sees the tail plus an
  `[Showing lines X-Y of Z. Full output: <path>]` notice, and the full raw
  output is streamed to a private (`0600`) temp file. The model can read it
  back with `read` and `offset`/`limit`.
- `bashMaxBuffer` is still accepted as a fallback for `bashMaxOutputBytes`.

The reusable pieces are exported from `truncate.ts` (`truncateHead`,
`truncateTail`, `truncateMiddle`, `truncateLine`), `output-files.ts`, and
`output-accumulator.ts`.

## Turn and step flow

```text
turn/start
  claim next-turn input
  step/start
  assemble system prompt + compacted history + tool schemas
  agent/request (waterfall) → llm/stream (waterfall) → adapter stream
    agent/assistant-stream: start → chunk* → end
    assistant/message (durable)
    tool calls → agent/tool-call → tools/pre-execute → execute → tool/result
  step/end
  tool calls remain, or next-step steering arrived → next step
  otherwise close
turn/end { completed | max-tokens | budget | aborted | error }
```

`turn/*`, `step/*`, `user/message`, `assistant/message`, and `tool/result` are
durable session events. `agent/*` events carry the live agent; `agent/request`
and `llm/stream` are waterfalls that let plugins rewrite the request or stream.

## Reliability and context

- **Retries** — transport failures, 429, 408/409/425, and 5xx responses are
  retried with exponential backoff (`retryDelayMs`, default 250, capped at 30s)
  and a provider `Retry-After` hint. Auth and validation 4xx responses are
  terminal, and a call that already produced blocks is not retried.
- **Timeouts** — each attempt has a per-request timeout (`requestTimeoutMs`,
  default 300s; `0` disables it). The turn abort signal is combined with the
  timeout, so cancellation still wins.
- **Usage and budgets** — `agent.stats` exposes cumulative tokens, optional cost,
  model/tool call counts, retries, and compactions. `maxTurnTokens` and
  `maxSessionTokens` stop a turn with `turn/end { reason: 'budget' }`; optional
  `pricing` is used only for cost accounting and does not change requests.
- **Compaction** — when `CompactionService` is mounted, history that crosses
  `contextWindow - reserveTokens` is summarized by the model into a structured
  checkpoint (goal, progress, decisions, next steps, file lists). Recent history
  (about `keepRecentTokens`) is kept verbatim, and the checkpoint is appended as
  a durable `compaction` event, so `deriveMessages()` projects it on resume.
  Compaction is iterative: the next summary updates the previous one. A length
  stop or context-overflow error triggers one recovery pass: the failed
  assistant attempt is omitted with a durable `context_edit`, history is
  force-compacted, and the request is retried once. When the service is absent,
  `buildRequest` trims oldest-first to fit
  `contextWindow - maxTokens - system`, never orphaning a tool result.
- **Persistence & resume** — with `sessions.dir`, every event is appended to
  `<id>.jsonl`. `ctx.sessions.open(id)` replays it; pass the session to
  `ctx.agents.create({ session })` to continue a conversation.

## Session tree and branching

A session is an **append-only tree**, not a flat log. Every event has an `id`
and a `parentId`, and the session tracks a `leafId`. Appending adds a child of
the leaf. Branching appends a small `session/leaf` marker and moves the leaf, so
no history is ever deleted and the branch survives a restart even before the
next message:

```ts
const result = await agent.branchFrom(nodeId)               // keep the node, continue from it
const edit = await agent.branchFrom(userId, { mode: 'edit' }) // re-edit a user message
const full = await agent.branchFrom(nodeId, { summarize: true }) // branch + summary
// result.targetId   → new leaf (the node, or its parent when editing)
// result.editorText → the user message, when mode is 'edit'
// result.summary    → the durable branch summary, when summarize was set
```

- `mode: 'continue'` (default) keeps the selected node: the leaf is the node, so
  selecting an assistant answer keeps the answer and you can continue from it.
  When the node is an assistant message with tool calls, the leaf advances
  through its tool results so the whole exchange stays in context.
- `mode: 'edit'` moves the leaf to a user message's parent and returns the text
  for editing and resending.
- `deriveMessages()` projects the **active path** from the leaf to the root,
  applying the latest `compaction` checkpoint and every `branch_summary` on the
  way. Dangling tool calls and orphaned tool results left by a cut are dropped.
- `session.getTree()` returns the whole tree as nested nodes; the example's
  `/tree` view flattens it with connectors, keeping single-child chains flat and
  indenting only at real branch points.
- **Branch summarization** (`summarize: true`) walks from the old leaf back to
  the deepest common ancestor, summarizes the abandoned entries with the model,
  and appends a `branch_summary` event at the new position. If the summarizer
  fails, the leaf still moves and `agent/branch-failed` is emitted.
- `context_edit` entries are the only mechanism that removes an entry from the
  model projection; they never delete the underlying session event.
- Legacy linear JSONL logs (no `id`/`parentId`) are migrated lazily on load by
  chaining events in order, and the active leaf is the last persisted entry.

## Session names, labels, and export

- `/name <text>` sets a durable `session_info` entry; `/name` clears it. The
  resume picker shows the name instead of the first user message.
- `/label <node-id> [text]` sets a durable label on a tree node; an empty label
  clears it. In the tree picker, press `l` to prefill the command for the
  selected node.
- `/export [path]` writes the active branch to Markdown, or to JSONL when the
  path ends in `.jsonl`. Parent directories are created. The raw session log is
  never modified.

`name`/`label` are metadata: they are persisted but never enter model context.

## Teammate teams

`TeamService` adds a **lead + workers** collaboration model (modeled on Pi's
teammate extension). The lead creates 1-8 persistent workers, each an
independent `Agent` with its own context window, over in-memory sessions. They
share one dependency-aware task board and route messages peer-to-peer:

```text
user → lead (your agent)
         ├── shared task board
         ├── worker A ◄──► worker B
         └── worker C ◄──► worker D
```

```ts
await ctx.plugin(TeamService)
// the lead's agent calls team_create; or create directly:
const team = ctx.team.createTeam({
  objective: 'find the flaky test',
  mode: 'debate',
  workers: [
    { name: 'net', role: 'network', task: 'inspect the connection code' },
    { name: 'sm', role: 'state machine', task: 'map the state transitions' },
    { name: 'critic', role: 'adversary', task: 'falsify the other two theses' },
  ],
  maxRounds: 8,
  maxMessages: 200,
}, leadAgent)
await ctx.team.waitFor('all_idle', 120_000)
console.log(ctx.team.formatStatus())
await ctx.team.shutdown()
```

Tools (registered globally, resolved by `ToolCallContext.agent`):

| Tool | Who | Purpose |
|---|---|---|
| `team_create` | lead | Create the team and start workers asynchronously |
| `team_message` | lead + workers | Message one teammate or broadcast with `*` |
| `team_task` | lead + workers | `list`/`get`/`create`/`claim`/`assign`/`update` the shared board |
| `team_status` | lead | Snapshot of workers, tasks, messages, usage |
| `team_wait` | lead | Wait for `all_idle`, `tasks_complete`, or `new_message` |
| `team_shutdown` | lead | Stop one worker or the whole team |

Workers are scoped with `AgentOptions.tools` (they never see `team_create`) and
`includeSystemPrompt: false`, so only their role prompt is sent. When a worker
finishes a round without messaging the lead, its final text is forwarded as a
fallback report, so results are never silently lost.

Task-board rules: a pending task with unfinished dependencies is `blocked` and
cannot be claimed; workers may only claim unowned tasks or update tasks they
own; the lead can assign, reopen, and cancel.

Limits: 8 workers, 30 rounds/worker, 200 messages by default, 16 KiB per
message, 128 tasks. Mount-time events: `team/change` (any state change) and
`team/message` (one routed message). A team lives only in the current context;
switching the chat session shuts it down.

Worker sessions use `ctx.sessions.create`, so their transcripts are exposed via
`ctx.team.workerSession(name)` / `ctx.team.transcript(name)`. Team roster,
tasks, messages, and counters are written to `<sessions.dir>/teams/team.json`
(debounced) and restored when `TeamService` is mounted again; a restored lead is
reattached lazily when it first uses a team tool. Pass
`TeamService({ worktrees: true })` to give each worker a detached git worktree
(requires a committed repo); worktrees are removed on shutdown and are not
recreated after a restart.

## Extension points

- **Add a provider** — `ctx.llm.register(provider, adapter)`.
- **Add a capability** — `ctx.tools.register({ name, description, parameters, execute })`.
- **Shape the prompt** — `ctx.systemPrompt.register({ name, content, order })`.
- **Rewrite a request** — `agent/request` (waterfall).
- **Rewrite or replace a stream** — `llm/stream` (waterfall).
- **Guard or short-circuit a tool** — `tools/pre-execute` (serial); return a
  `ToolResult` to replace execution.
- **Observe** — `session/event`, `agent/turn-start`, `agent/step-start`,
  `agent/assistant-stream`, `agent/tool-result`, `agent/compaction`,
  `agent/context-edit`, `agent/overflow-recovery`, `agent/branch`, and more.
- **Compaction policy** — mount `CompactionService` with
  `{ enabled, reserveTokens, keepRecentTokens, maxSummaryTokens, instructions, system }`,
  or listen for `agent/compaction` / `agent/compaction-failed`.
- **Teammate teams** — mount `TeamService`; observe `team/change` and
  `team/message`, or call `ctx.team` directly (`createTeam`, `sendMessage`,
  `taskAction`, `waitFor`, `shutdown`).

## Input queues

An agent has two ordered input lists:

- `agent.send(message)` — queue for the next turn; wakes an idle agent.
- `agent.steer(message)` — queue for the current turn's next step boundary.

`agent.cancel()` aborts in-flight work and drops queued input; a cancelled turn
closes with `turn/end { reason: 'aborted' }`.

## Test

```sh
yarn test agent
```

## Not yet implemented

- A headless JSON/RPC entry point. This was evaluated and intentionally
  deferred; the TUI is the supported interface for now.
- Streaming tool-result presentation and nested subagents.
- Prompt caching and provider-specific request metadata.
- Session forking (copying one path into a new session file).
- An editable tree view beyond labels.
- Remote/SSE MCP transports; only stdio is implemented.
- Recreating git worktrees after a team restart; existing worktree paths are
  reused if still present.
- External telemetry. `agent.stats` covers local usage/counters.
