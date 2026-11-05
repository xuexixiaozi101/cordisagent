# Cordis Agent —— 插件化智能体运行时

> 基于 **Cordis**（DeepSeek Harness 同款元框架）构建的可组合 Agent 运行时，
> 借鉴 **Pi** coding agent 的极简上下文管理思想，实现"对话循环 + 工具调用 +
> 会话树分支 + 上下文压缩 + 多智能体协作"的完整能力。

---

## 一句话介绍

在 Cordis 的插件/服务/事件模型上，从零实现了一个**可组合、可观测、可恢复**的
LLM Agent 运行时：一次对话 = 一棵 append-only 会话树，模型每次请求都是从日志
"投影"出的视图，因而历史永不丢失、上下文始终可控。

---

## 项目背景

主流 Agent 框架普遍存在三个问题：

1. **单体耦合**：模型调用、工具、存储、上下文策略写死在一起，换 provider 或换
   持久化方案要动核心代码；
2. **上下文失控**：要么等 token 爆了才粗暴截断，要么把完整工具输出直接塞进模型，
   单个 `bash`/`read` 结果就能挤爆窗口；
3. **历史不可逆**：对话只能线性追加，想改一条历史消息、从某个节点重新分叉，只能
   清空重来。

本项目利用 Cordis 的**时空可组合性**（服务注入 + 类型化事件 + waterfall/serial
钩子），把 Agent 的每个能力拆成独立插件，并借鉴 Pi 的"三道防线"上下文管理，
把上述问题在架构层面解决。

---

## 技术栈

| 类别 | 选型 |
|---|---|
| 语言 / 运行时 | TypeScript 5.9（strict、ESM）、Node.js |
| 基础框架 | **Cordis 4**（服务容器 + 事件总线 + 插件热插拔） |
| 模型接入 | OpenAI-compatible streaming chat-completions（OpenAI / DeepSeek 等） |
| 会话持久化 | append-only JSONL，支持旧格式懒迁移 |
| 终端 UI | 自研 ANSI 全屏 TUI（流式渲染、思考块、工具盒子、会话树选择器） |
| 工程化 | Yarn 4 workspaces、Vitest、ESLint、tsc/esbuild、Yakumo |

---

## 系统架构

```
                         ┌─────────────────────────────┐
                         │        Cordis Context        │
                         │  (服务注入 / 类型化事件总线)  │
                         └──────────────┬──────────────┘
        ┌───────────────┬───────────────┼───────────────┬───────────────┐
        ▼               ▼               ▼               ▼               ▼
   LlmService     ToolsService    SessionService  CompactionService  TeamService
  provider 路由    工具注册/派发     append-only 树    LLM 摘要/阈值     lead + workers
  流式适配器         schema/守卫        JSONL 持久化      迭代式 checkpoint   任务板/消息路由
        │               │               │               │               │
        └───────────────┴───────────────┴───────────────┴───────────────┘
                                        ▼
                                   Agent (驱动循环)
                        turn → step → request → stream → tool-calls
```

8 个可独立挂载的服务，通过 `ctx` 注入并按事件协作；`agentHarness` 提供默认组合，
也可逐个 `ctx.plugin(...)` 自由替换。

### 事件驱动的扩展点

- **waterfall**：`agent/request`（改写请求）、`llm/stream`（替换/包装流）
- **serial**：`tools/pre-execute`（拦截或短路工具执行）
- **emit**：`session/event`、`agent/turn-start`、`agent/step-start`、
  `agent/assistant-stream`、`agent/tool-result`、`agent/compaction`、
  `agent/branch`、`team/change`、`team/message` 等

---

## 核心功能

### 1. 可组合的 Agent 驱动循环
- 一个 Agent 独占一个 append-only 会话，每个 turn 驱动"模型请求 → 流式响应 →
  工具执行 → durable 历史"的完整闭环；
- 双输入队列：`send()` 排队下一 turn，`steer()` 在当前 turn 的 step 边界插话；
  `cancel()` 中止在途工作并丢弃队列；
- 流式块装配器（`BlockAssembler`）把 text / reasoning / tool-call 增量拼装成
  结构化的 assistant 消息。

### 2. 会话树与分支（本项目的核心差异点）
- 会话是**带 `id`/`parentId` 的树**，而非扁平日志；append 只在 leaf 下加子节点，
  分支只移动 leaf 指针，**历史永不删除**；
- `deriveMessages()` 从 leaf 向根投影出"模型当前可见视图"，并应用最近的压缩
  checkpoint 与沿途所有分支摘要，自动丢弃被切断的悬空 tool call/result；
- 支持三种分支模式：`continue`（从某节点继续）、`edit`（回填用户消息重编辑）、
  `summarize`（放弃路径先让模型总结再分叉）；
- 终端 TUI 提供可视化**会话树选择器**（`Ctrl-T` / `/tree`），带连接线的分支视图。

### 3. 三防线上下文管理（借鉴 Pi）
| 防线 | 时机 | 手段 |
|---|---|---|
| ① 入上下文前截断 | 工具执行时 | head/tail 截断（行 + 字节双上限），超限完整输出落 0600 临时文件，模型用 `read` + `offset/limit` 回读 |
| ② 历史压缩 | 每轮/溢出前 | 结构化摘要（Goal/Progress/Decisions/Next steps），保留最近 N tokens，**迭代式**更新上一份摘要而非重头总结 |
| ③ 请求期投影 | 每次发请求前 | 从会话树投影视图；未挂 CompactionService 时按 `contextWindow - maxTokens - system` 最旧优先裁剪，且**绝不切断 tool call/result 对** |

### 4. 内置工具集（8 个）
`get_time` / `read` / `write` / `edit` / `bash` / `grep` / `find` / `ls`，
统一以工作目录为根、支持逐调用 `cwd` 覆盖、拒绝未知参数；`edit`/`write` 返回
diff，`bash` 流式输出进有界缓冲并分离 stdout/stderr/exitCode。

### 5. 多智能体协作（Teammate Teams）
- **lead + 1~8 workers** 模型，每个 worker 是独立 Agent、独立上下文窗口；
- **依赖感知共享任务板**：`pending`/`blocked`/`in_progress`/`completed`/`cancelled`，
  未完成依赖的任务不可认领，完成依赖后自动解锁；同步状态机保证认领/更新是原子临界区；
- **点对点消息路由**：worker 之间可直连通信，支持广播 `*`；worker 被工具白名单与
  `includeSystemPrompt: false` 隔离，看不到 `team_create`，只发送角色提示词；
- 资源上限：8 workers / 30 rounds / 200 messages / 16 KiB 每条 / 128 tasks；
- 竞争性模式（parallel / debate / review），debate 模式下要求独立论点与相互证伪。

### 6. 可靠性与恢复
- **重试与超时**：401/400 等 4xx 终止；429/5xx/网络错误按指数退避重试，支持 `Retry-After`；
  每次请求默认 300s 超时，已产出块不重试；
- **溢出恢复**：length stop 或 context-overflow 时，用 `context_edit` 省略失败尝试、强制压缩、
  重试一次；
- **持久化与恢复**：每个事件追加到 `<id>.jsonl`，分支写入 `session/leaf` 标记，
  即使分支后立即退出，resume 也能回到新 leaf；
- **流派生兼容**：无 `id`/`parentId` 的旧线性日志加载时按顺序链式迁移。

### 7. 默认 coding prompt 与项目上下文
- `agentHarness` 默认挂载 `codingPrompt`：coding preamble、cwd/platform/node、
  从 git root 到 cwd 的 `AGENTS.md`；
- DeepSeek profile 支持 `DEEPSEEK_API_KEY` / `DEEPSEEK_BASE_URL`，并校验
  `contextWindow` / `maxTokens` / `requestTimeoutMs` / `temperature`。

### 8. 全屏终端 UI
模型输出流式纯文本，推理内容显示为暗色 `💭` 块，工具调用/结果渲染成青色 `⚙`
盒子；`↑`/`↓` 翻输入历史，`PgUp`/`PgDn` 滚动，`Esc` 中止当前 turn，非 TTY
自动降级为普通流式 REPL。支持 `@file` 补全、`/skill`、`/name`、`/label`、`/export`。

### 9. Skills、团队隔离与观测
- **Skills**：扫描 `skills/*/SKILL.md`，只把 name/description/path 放进 prompt；
  `/skill <name>` 或模型按需 `read` 加载完整指令；
- **Team**：worker session 通过 `ctx.sessions` 持久化，提供 `transcript()`；
  roster/tasks/messages 写入 `<sessions.dir>/teams/team.json` 并在下次挂载时恢复；
  可选 `worktrees: true` 为每个 worker 创建 detached git worktree，退出时清理；
- **MCP**：stdio JSON-RPC client，自动 initialize、tools/list、tools/call，
  工具以 `mcp__server__tool` 注册；
- **观测**：`agent.stats` 累计 token/cost、model/tool calls、retries、compactions；
  `maxTurnTokens` / `maxSessionTokens` 超限以 `budget` 结束 turn；
- **恢复/压测**：torn JSONL 尾部忽略、多 MB bash 输出仍保持有界内存。

---

## 工程亮点

- **一切皆插件**：provider、工具、持久化、压缩策略、多智能体全部可替换，核心
  循环零硬编码；
- **durable log 与 model context 解耦**：压缩/编辑/分支都不改历史，只改投影，
  同时实现"历史不丢"与"上下文可控"；
- **类型安全的事件契约**：通过 `declare module 'cordis'` 扩展 `Context` 与
  `Events`，服务与事件全程有类型提示；
- **可注入 `fetch` 的适配器**：OpenAI 适配器把网络层做成依赖注入，测试无需真实
  网络；
- **UTF-8 多字节安全的截断原语**：`truncateHead/Tail/Middle/Line` 在字节边界上
  正确处理 continuation byte，绝不产生半个字符或半行。

---

## 量化指标

| 指标 | 数值 |
|---|---|
| 源码规模 | 28 个 TS 模块，约 **7,500** 行 |
| 内置服务 | 8 个（LLM/工具/设置/提示词/会话/压缩/团队/Agent） |
| 内置工具 | 8 个 |
| 会话事件类型 | turn/step/user/assistant/tool/compaction/branch_summary 等 |
| 扩展点 | 2 个 waterfall + 1 个 serial + 10+ emit 事件 |
| 单元测试 | **138** 个用例，约 3,300 行，覆盖分支/压缩/团队/工具/可靠性/导出/边界 |
| 示例代码 | 约 4,000 行（含 3,500+ 行全屏 TUI） |
| 团队规模上限 | 8 workers / 30 rounds / 200 messages / 128 tasks |

---

## 简历精简版（可直接粘贴）

**Cordis Agent —— 插件化 LLM 智能体运行时**（个人项目 / 基于 Cordis 4 + TypeScript）

- 在 **Cordis**（DeepSeek Harness 同款可组合元框架）之上，借鉴 **Pi** 的极简
  上下文管理思想，从零实现可组合、可恢复的 Agent 运行时，源码约 7,500 行、138 个
  单测。
- 设计 **append-only 会话树**：以 `id/parentId` 组织对话，支持从任意节点
  `continue`/`edit`/`summarize` 分支，`deriveMessages()` 从日志投影模型视图，
  实现"历史永不丢失 + 上下文始终可控"。
- 实现**三防线上下文管理**：工具输出入上下文前 head/tail 截断并落盘、LLM 迭代式
  结构化压缩、请求期投影裁剪；裁剪绝不切断 tool call/result 对。
- 以**服务 + 类型化事件**解耦架构：8 个可独立挂载服务、2 个 waterfall 与 1 个
  serial 钩子，provider、工具、持久化、压缩策略均可热替换。
- 实现 **lead + 8 workers 多智能体协作**：依赖感知共享任务板（原子状态机）、
  点对点消息路由、角色隔离与资源配额，支持 parallel/debate/review 模式。
- 自研 **ANSI 全屏 TUI**：流式输出、思考块、工具盒子、会话树选择器，非 TTY 自动降级。
