# Pi Agent 上下文管理机制总结

> 目的：梳理 `~/github/pi`（Pi coding agent）如何管理模型上下文，作为改进
> `cordis/packages/agent` 的参考。
>
> 源码位置：Pi 仓库根目录下 `packages/coding-agent`、`packages/agent`、
> `packages/ai`。本文所有路径均相对 Pi 仓库根。
>
> **Phase 0 status note:** 本文写于 cordis agent 实现之前，第 6 节的“现状对比”
> 是历史记录，已不代表当前实现。当前能力与差距见
> [COMPLETENESS.md](COMPLETENESS.md)。

---

## 0. 核心思想

Pi 把「上下文管理」拆成三道互相独立的防线，而不是等上下文爆了再一次性裁剪：

| 防线 | 时机 | 手段 | 主要实现 |
|---|---|---|---|
| 第一道：**入上下文前截断** | 工具执行时 | head/tail/middle 截断 + 完整输出落临时文件 | `core/tools/truncate.ts`、`core/tools/output-accumulator.ts`、`utils/output-files.ts` |
| 第二道：**历史压缩** | 每轮开始 / 溢出 / 手动 | LLM 结构化摘要 + 保留最近 N tokens | `core/compaction/*` |
| 第三道：**请求期投影** | 每次发请求前 | 从 append-only 日志投影出「模型当前能看到的视图」，可用 `context_edit` 局部改写/省略 | `core/session-manager.ts`、`core/agent-session.ts` |

关键设计取舍：

1. **durable log 与 model context 解耦**。会话日志是 append-only 的树，模型看到的
   是每次请求时从日志「投影」出来的视图（`buildSessionProjection`）。压缩、编辑、
   省略都不删历史，只影响投影。
2. **截断优先于压缩**。单个工具输出在进入上下文前就被限制在 2000 行 / 50KB，完整
   内容写到本地临时文件，模型需要时再用 `read` + `offset/limit` 取。这样单个巨大
   输出不会挤爆上下文，也不需要为它做摘要。
3. **压缩是带结构的、可迭代的**。摘要用固定的 `## Goal / ## Progress / ...` 模板，
   下一次压缩在上一份摘要上做增量更新（`previousSummary`），而不是从头重新总结。
4. **绝不切在 tool result 上**。切点只会落在 user/assistant 等「可切」消息上，保证
   tool call / tool result 成对。

---

## 1. 数据模型：三层分离

```
SessionEntry[]（append-only，持久化 JSONL）
        │  buildSessionProjection()
        ▼
ProjectedSessionEntry[]（应用了 context_edit 的投影）
        │  convertToLlm()
        ▼
Message[]（provider 真正收到的消息）
```

- 会话日志条目类型见 `packages/coding-agent/src/core/session-manager.ts`：
  `message`、`compaction`、`branch_summary`、`context_edit`、`custom`、
  `custom_message`、`model_change`、`thinking_level_change`、`label` 等。
- 投影：`buildSessionProjection(entries, leafId, byId)` 沿叶到根走一遍，处理
  compaction 边界（只保留最近一次压缩的头部，旧压缩条目在保留区间内贡献为空），
  并应用 `context_edit`。
- 转换：`packages/coding-agent/src/core/messages.ts` 的 `convertToLlm()` 把
  coding-agent 专有消息（`bashExecution`、`custom`、`branchSummary`、
  `compactionSummary`）映射成 provider 的 user/assistant/toolResult。

这种分层让「历史不丢」和「上下文可控」同时成立。

---

## 2. 第一道防线：工具输出的截断与落盘

### 2.1 截断原语 `core/tools/truncate.ts`

三个独立原语，**行数与字节数两个限制，谁先到算谁**（默认 `DEFAULT_MAX_LINES = 2000`、
`DEFAULT_MAX_BYTES = 50 * 1024`）：

| 函数 | 语义 | 适用 |
|---|---|---|
| `truncateHead(content)` | 保留**头部**，丢弃尾部；绝不返回半行 | `read`、`grep`、`find`、`ls`（想看开头/顺序结果） |
| `truncateTail(content)` | 保留**尾部**，丢弃头部；允许首行部分截断 | `bash`（错误、最终结果通常在末尾） |
| `truncateMiddle(content, maxBytes)` | 保留**首尾各一半**，中间替换为 `…N chars truncated…` | MCP 结果、codemode 脚本输出（类似 Codex） |

返回值 `TruncationResult` 很完整，携带 `truncatedBy: "lines" | "bytes"`、`totalLines`、
`totalBytes`、`outputLines`、`lastLinePartial`、`firstLineExceedsLimit` 等，让调用方
能生成精确的「下一步怎么办」提示。UTF-8 多字节边界处理正确（`truncateStringToBytesFromEnd`、
`truncateMiddle` 里跳过 continuation byte `10xxxxxx`）。

另有 `truncateLine(line, 500)`：单行超过 500 字符就截断，专用于 grep 匹配行。

### 2.2 流式有界输出 `core/tools/output-accumulator.ts`

`OutputAccumulator` 是 bash 等流式工具的缓冲区，特点：

- 增量 `append(Buffer)`，用流式 UTF-8 decoder，**只保留尾部 `maxRollingBytes`**
  用于展示快照，内存有界。
- 一旦超过阈值（`totalRawBytes > maxBytes || totalDecodedBytes > maxBytes ||
  totalLines > maxLines`），**惰性打开临时文件**，把已收到的原始 chunk 与后续输出全部
  写入文件（`utils/output-files.ts` 的 `createOutputFileStream`）。
- `snapshot()` 返回截断后的展示内容 + `fullOutputPath`；
  `readFullOutput(maxBytes)` 在需要时读取完整内容，超过 `maxBytes` 时按首尾各半 + 
  `[... N bytes omitted ...]` 返回（供程序化调用，如 codemode）。
- `finish()` / `closeTempFile()` 负责收尾与 flush。

这就是题述的「工具输出超过上限不会全量发送，只截取头尾；命令输出特别巨大时把完整
原始输出重定向/写入本地临时文件」。

### 2.3 各工具策略矩阵

| 工具 | 截断方式 | 行/条目上限 | 字节上限 | 完整输出落盘 |
|---|---|---|---|---|
| `bash` | `truncateTail`（保留末尾） | 2000 行 | 50KB | 是（`*.log`，消息尾附 `Full output: <path>`） |
| `read` | `truncateHead` | 2000 行 | 50KB | 否，提示 `Use offset=N to continue` |
| `grep` | `truncateHead` + `truncateLine` | 100 匹配 | 50KB | 否 |
| `find` | `truncateHead` | 1000 结果 | 50KB | 否 |
| `ls` | `truncateHead` | 500 条目 | 50KB | 否 |
| MCP 工具 | `truncateMiddle` | — | 20KB (`MCP_OUTPUT_MAX_BYTES`) | 是（`pi-mcp-*.txt`） |
| codemode 脚本 | 首尾各半 | — | 10000 tokens | 是（`pi-codemode-*.txt`） |

每个工具在 `description` 里就把限制写清楚，并在截断时追加可操作提示，例如：

- bash：`[Showing lines X-Y of Z. Full output: /tmp/pi-output-xxxx.log]`
- read：`[Showing lines 1-2000 of 5432. Use offset=2001 to continue.]`
- read 首行就超限：`[Line N is 120KB, exceeds 50KB limit. Use bash: sed -n 'Np' file | head -c 51200]`

### 2.4 落盘工具 `utils/output-files.ts`

统一的临时文件出口，全部写到 OS 临时目录：

```ts
createOutputFilePath(prefix, ext)  // <tmpdir>/<prefix>-<8字节随机hex><ext>
writeOutputFile(prefix, ext, data) // flag: "wx"，mode 0o600（仅用户可读）
createOutputFileStream(prefix, ext) // 流式写
```

用 `wx` 避免跟随他人预置的符号链接，`0o600` 保护可能含隐私的输出。真实产物：
`pi-output-*.log`（bash）、`pi-mcp-*.txt`（MCP）、`pi-codemode-*.txt/.png/...`。

### 2.5 `structuredContent`：给程序化调用者的额外通道

bash 工具除了给模型看的截断文本，还有 `structuredContent`（`BashToolOutput`）：
`{ output, truncated, full_output_path, exit_code, wall_time_seconds }`，其中
`output` 可到 1MB（`STRUCTURED_OUTPUT_MAX_BYTES`），供 codemode 脚本等程序化调用者
使用——由调用者决定给模型看多少。这实现了「模型可见」与「程序可见」的分离。

---

## 3. 第二道防线：Compaction（历史压缩）

实现集中在 `core/compaction/`：`compaction.ts`（主逻辑）、`branch-summarization.ts`
（分支摘要）、`utils.ts`（序列化与文件追踪）。

### 3.1 token 估算 `estimateTokens`

- 有 provider usage 时用真实值 `usage.totalTokens || input+output+cacheRead+cacheWrite`。
- 无 usage 时用 `chars/4` 启发式（偏保守、略高估）；图片按固定
  `ESTIMATED_IMAGE_CHARS = 4800` 字符计。
- `estimateContextTokens(messages)`：以「最后一条有 usage 的 assistant」为锚点，
  其之前的用 usage，其之后的消息逐条估算，避免重复计数。
- `estimateProjectedContextTokens(projection, branch)`：在存在 `context_edit` /
  compaction 时，不信任旧 usage，改为纯估算。

### 3.2 触发时机 `agent-session.ts::_checkCompaction`

三种自动触发，外加手动 `/compact`：

| 情形 | 条件 | 行为 |
|---|---|---|
| threshold（阈值） | `contextTokens > contextWindow - reserveTokens` | 压缩，不重试当前回复 |
| overflow（溢出，需重试） | context-overflow 错误或可恢复的 length stop | 先 `context_edit` 省略失败的 assistant（及 tool results），压缩，然后 `agent.continue()` 重试一次 |
| overflow（溢出，已完成） | 成功返回但超窗 | 压缩，保留已完成的回复 |
| manual | `/compact`、RPC、扩展 | 走 `compact()`，先中止当前操作 |

默认设置（`DEFAULT_COMPACTION_SETTINGS`）：`reserveTokens = 16384`、
`keepRecentTokens = 20000`、`enabled = true`，支持按模型覆盖
（`settingsManager.getCompactionSettings(model)`）。判定函数：
`shouldCompact(contextTokens, contextWindow, settings)`。

防重复触发：若 assistant 早于最近一次 compaction 边界，则跳过；
`_overflowRecoveryAttempted` 保证溢出恢复只做一次。

### 3.3 切点选择 `findCutPoint` / `findValidCutPoints`

算法（保留最近约 `keepRecentTokens` 的历史）：

1. 计算所有合法切点：只允许落在 user / assistant / bashExecution / custom /
   branchSummary / compactionSummary 这类消息上，**绝不落在 toolResult**。这样切在
   带 tool call 的 assistant 上时，其 tool results 也自然被保留。
2. 从最新往最旧累加估算 token，达到 `keepRecentTokens` 时，选 ≥ 该位置最近的合法切点。
3. 向后吞掉紧邻的、对上下文无贡献的元数据条目（label 等）。
4. 判断是否「切断了某个 turn」（切点不是 turn 起点）：若是，记录
   `turnStartIndex`，对被切开的 turn 前缀单独生成一份 `TURN_PREFIX_SUMMARIZATION_PROMPT`
   摘要，与主摘要拼接。

### 3.4 摘要生成

- 用一个独立的摘要 system prompt（`SUMMARIZATION_SYSTEM_PROMPT`）阻止模型「继续对话」。
- 对话先 `convertToLlm` 再 `serializeConversation` 成纯文本，包在
  `<conversation>` 标签里。
- 首次用 `SUMMARIZATION_PROMPT`，输出固定结构：
  `## Goal / ## Constraints & Preferences / ## Progress(Done/In Progress/Blocked) /
  ## Key Decisions / ## Next Steps / ## Critical Context`，并要求保留精确文件路径、
  函数名、错误信息。
- 迭代压缩用 `UPDATE_SUMMARIZATION_PROMPT`：把上一份摘要放进 `<previous-summary>`，
  要求**保留旧信息、只做增改**（In Progress → Done 等）。
- `maxTokens = min(0.8 * reserveTokens, model.maxTokens)`；分支摘要另用 `min(4096, ...)`。
- 摘要调用走 `retryAssistantCall`，复用统一重试策略；`stopReason === "error" |
  "length"` 视为失败（length 会得到不完整摘要，不能落盘）。
- `serializeConversation` 里 tool result 会被截到 `TOOL_RESULT_MAX_CHARS = 2000`，
  因为摘要不需要完整内容。

### 3.5 文件操作追踪

`utils.ts` 从 assistant 的 tool call（含 codemode 的 nested calls）中抽取
`read` / `write` / `edit` 的路径，累加到 `FileOperations`，再经 `computeFileLists`
得到 `readFiles`（只读）与 `modifiedFiles`（写过/改过），以 XML 追加到摘要末尾：

```
<read-files>...</read-files>
<modified-files>...</modified-files>
```

该列表存进 `CompactionEntry.details`，下次压缩时从上一份 entries 继续累积，保证
「哪些文件被动过」不因压缩而丢失。

### 3.6 `context_edit`：失败尝试的省略

`ContextEditEntry { targetId, replacement: {content} | null }` 是 append-only 的局部
改写：`replacement: null` 表示从投影中省略该条目；给了内容则替换其 content。
不删除原始日志，可被 `/tree`、resume、fork 正确重放。

主要用途：溢出恢复前 `_omitRecoveryAttempt()` 掉失败的 assistant 消息和它的 tool
results（否则重试时会再次带上导致溢出的内容）。`buildSessionProjection` 应用这些 edit。

### 3.7 分支摘要 `branch-summarization.ts`

会话是树。当用户 `/tree` 跳到另一分支时，离开的分支被摘要成 `branch_summary` 条目，
以 user 消息形式回灌（`BRANCH_SUMMARY_PREFIX/SUFFIX`）。`prepareBranchEntries` 从新到旧
按 token 预算取消息，但摘要类条目即使超预算也尽量保留。文件操作追踪同样跨分支累积。

---

## 4. 第三道防线：请求期上下文控制

### 4.1 结构化 system prompt（`core/system-prompt.ts`）

系统提示被拆成有序、可按名替换的 section（`SystemPromptSections`），除 `preamble`
外每个 section 用同名标签包裹，最终成为 transcript 里的 `SystemMessage.sections`。
好处：系统提示是「可独立更新的状态」，而不是每轮重新拼接的一整块文本。

### 4.2 工具声明的增量更新（`agent-loop.ts::declareToolChanges`）

Pi 不让工具清单每轮全量重复。`context.tools` 是**可执行**的集合，而 transcript 里的
`system` 消息通过 `toolsAdded` / `toolsRemoved` 声明**模型可见**集合的变化。每次请求
只发「与上次的差量」，回放时逐条应用即可得到当前工具集。这样增删工具不会反复污染
上下文，`/tree`、resume 也能忠实重放。

配合 `extensions/tool-search/`：大量工具可标记为 `codemode` / `deferred` 暴露，先用
BM25 `tool_search` 检索，命中后才「加载」进声明集，显著节省 system prompt 体积。

### 4.3 `transformContext` 钩子

`packages/agent/src/agent.ts` 暴露 `transformContext?: (messages, signal) =>
Promise<AssistantMessage[]>`，在 `convertToLlm` 之前对 `AgentMessage[]` 做转换。
coding-agent 用它挂载投影/压缩（`agent-session.ts` 中包装）。这是「给外部插件插入
上下文裁剪/改写」的通用扩展点。

### 4.4 流式输出的边界控制

`packages/agent/src/agent-loop.ts`：当 assistant 因输出 token 上限被截断
（`stopReason === "length"`）时，**不执行**该消息里的任何 tool call，而是全部返回
错误结果，提示模型重发完整参数——避免用被截断的 JSON 参数去执行危险操作。

---

## 5. 其它值得注意的细节

- **图片**：read 支持图片，自动按模型能力 resize；不支持图片的模型会收到
  `[Current model does not support images...]` 的占位文本。
- **stdout 接管**（`core/output-guard.ts`）：把 `process.stdout.write` 重定向到
  stderr，防止子进程/库的杂散输出污染 TUI，与上下文无直接关系但同属「输出卫生」。
- **压缩不可用/失败**时通过 `session_compact_failed` 事件上报，UI 提示用户。
- **`bashExecution` 的 `excludeFromContext`**：`!!` 前缀执行的命令不进模型上下文。

---

## 6. 与 `cordis/packages/agent` 的历史对比（写作时）

| 能力 | Pi | cordis agent 现状 |
|---|---|---|
| 日志/上下文分离 | append-only 树 + 投影 + `context_edit` | append-only 线性 `Session`，`deriveMessages()` 直接投影，无编辑 |
| 工具输出截断 | head/tail/middle + 行/字节双限 + 落盘临时文件 | `read` 有行/字节截断；`bash` 仅靠 `exec` 的 `maxBuffer`，超限直接报错；无落盘、无 tail、无 middle |
| 落盘完整输出 | `output-files.ts` 统一出口，多工具复用 | 无 |
| 压缩 | LLM 结构化摘要 + 增量更新 + 切点算法 + 文件追踪 | `compactMessages()`：按 chars/4 估算，**从最旧直接删除**，无摘要 |
| 压缩触发 | 阈值/溢出/手动，按模型配置 | 每次 `buildRequest` 按 `contextWindow - maxTokens - system` 预算裁剪 |
| 溢出恢复 | 省略失败尝试后 compact + retry 一次 | 无 |
| tool call/result 配对 | 切点保证成对 | `compactMessages` 会跳过 leading `tool`，基本保证 |
| 工具声明 | 增量 toolsAdded/toolsRemoved + tool_search 延迟加载 | 每轮 `ctx.tools.schemas()` 全量发送 |
| system prompt | 结构化 sections，可独立更新 | `SystemPromptService` 有序 section 拼接（较好） |
| 结构化输出通道 | `structuredContent` 与模型文本分离 | `ToolResult.content` 单一字符串 |
| 分支 | 会话树 + 分支摘要 | 无 |

主要差距：**cordis agent 的 compaction 是「无摘要的丢弃」，且工具输出没有落盘通道**。
前者会导致早期任务目标、决策、文件清单彻底丢失；后者会让超大 bash 输出直接抛错而非
降级为可检索的临时文件。

---

## 7. 借鉴路线图（建议按优先级）

### P0 — 低风险、收益直接

1. **引入 `truncate.ts` 三原语**：把 `truncateHead/Tail/Middle` + `TruncationResult`
   移植进 `packages/agent/src`，`read`/`grep`/`find`/`ls` 用 head，`bash` 用 tail。
2. **bash 输出改流式累积 + tail 截断 + 落盘**：用 `OutputAccumulator` 思路，超限时写
   临时文件，结果末尾附 `[Showing last ... Full output: <path>]`。去掉「maxBuffer 超限
   即报错」的行为。
3. **统一 `output-files.ts`**：`writeOutputFile` / `createOutputFileStream`，
   `mode 0o600` + `flags: "wx"`。

### P1 — 上下文质量核心

4. **把 `compactMessages` 升级为「摘要 + 保留近端」**：
   - 增加 `estimateContextTokens`（优先 usage，缺失才 chars/4）。
   - 触发条件改为 `> contextWindow - reserveTokens`（`reserveTokens` 可配）。
   - 保留最近 `keepRecentTokens`，对更早部分调用 LLM 生成结构化摘要。
   - 摘要以一条 `compaction` 事件写入 `Session`（新增 event type），
     `deriveMessages()` 时投影为一条 user 消息（带 `<summary>` 标签）。
5. **摘要模板与增量更新**：移植 `SUMMARIZATION_PROMPT` /
   `UPDATE_SUMMARIZATION_PROMPT`，第二次起在 `previousSummary` 上增量更新。
6. **切点安全**：绝不在 `tool` 结果上开切；切在 assistant 时保留其后 tool results。

### P2 — 进阶

7. **`context_edit` / 溢出恢复**：新增可省略条目的投影机制，溢出时省略失败 assistant
   并重试一次。
8. **工具声明增量**：在 `GenerateOptions` 里支持 tools 差量，或至少把不常用工具做
   `tool_search` 延迟加载。
9. **文件操作追踪**：摘要里附带 `<read-files>` / `<modified-files>`。
10. **`structuredContent`**：给 `ToolResult` 增加结构化字段，程序化调用者（如未来的
    codemode）可与模型可见文本分离。
11. **分支/树**：若需要多分支探索，再引入会话树与分支摘要。

---

## 附：关键源码索引

| 主题 | 文件 |
|---|---|
| 截断原语 | `packages/coding-agent/src/core/tools/truncate.ts` |
| 流式有界输出 | `packages/coding-agent/src/core/tools/output-accumulator.ts` |
| 临时文件出口 | `packages/coding-agent/src/utils/output-files.ts` |
| bash 工具 | `packages/coding-agent/src/core/tools/bash.ts` |
| read 工具 | `packages/coding-agent/src/core/tools/read.ts` |
| MCP 截断 | `packages/coding-agent/src/extensions/mcp/tools.ts` |
| codemode 截断 | `packages/coding-agent/src/extensions/codemode/execute.ts` |
| 压缩主逻辑 | `packages/coding-agent/src/core/compaction/compaction.ts` |
| 摘要序列化/文件追踪 | `packages/coding-agent/src/core/compaction/utils.ts` |
| 分支摘要 | `packages/coding-agent/src/core/compaction/branch-summarization.ts` |
| 投影与 context_edit | `packages/coding-agent/src/core/session-manager.ts` |
| 压缩触发/溢出恢复 | `packages/coding-agent/src/core/agent-session.ts` |
| 消息转换 | `packages/coding-agent/src/core/messages.ts` |
| 结构化 system prompt | `packages/coding-agent/src/core/system-prompt.ts` |
| Agent loop / 工具声明增量 | `packages/agent/src/agent-loop.ts` |
| transformContext 钩子 | `packages/agent/src/agent.ts` |
| 工具检索延迟加载 | `packages/coding-agent/src/extensions/tool-search/tool.ts` |
