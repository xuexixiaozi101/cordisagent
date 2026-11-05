# 完成度与验收清单

> **目标 B：日常可用的 coding agent，而不是 Pi 的完整复刻。**
>
> 运行范围：DeepSeek / OpenAI-compatible chat-completions；TUI + 一次性运行。
> 本文件是 Phase 0 基线：后续每完成一项，都应更新状态和证据。

## 1. 什么叫“完成”

目标 B 完成需要同时满足：

1. 能连续完成多步骤编码任务，不因上下文溢出而中断；
2. 退出或重启后能从会话树恢复，并继续同一分支；
3. 有稳定的 coding system prompt、项目上下文和工具使用约束；
4. 有可回归的测试基线，CI 能拦住破坏 loop/session/tools 的改动。

明确不做（避免范围膨胀）：

- Anthropic / Google / Bedrock / OAuth 登录；
- 图片、PDF、多模态输入；
- Pi 的完整 codemode / theme / package 生态；MCP 只支持 stdio 子集，
  remote/SSE transport 暂不做；
- Pi 的 RPC/JSON/SDK 全接口矩阵；headless JSON 暂不做，当前以 TUI 为主。

## 2. 当前基线

| 能力 | 状态 | 说明 |
|---|---|---|
| Agent loop | ✅ | 流式响应、工具循环、steering、取消、并行工具、重试 |
| Session | ✅ | append-only JSONL、会话树、resume、删除、name/label/export |
| Compaction | 🟡 | 阈值摘要 + overflow recovery + context_edit；文件清单仍不跨 checkpoint 累积 |
| Tools | ✅ | 8 个基础工具、head/tail 截断、超限落盘、diff、未知参数拒绝 |
| Provider | ✅ | DeepSeek/OpenAI-compatible；环境变量凭证、默认 baseURL、limits 校验 |
| System prompt | ✅ | 默认 coding prompt + cwd/环境 + AGENTS.md 发现；可用 `codingPrompt:false` 关闭 |
| TUI | 🟡 | 流式、树、resume、@file、name/label/export；无图片、模型选择 |
| Headless | ⏸️ | 明确暂不做 headless JSON/RPC，当前以 TUI 为主 |
| Team | 🟡 | 任务板/消息路由；可选 git worktree、worker session/transcript 持久化；roster/tasks/messages 自动恢复，worktree 路径不重建 |
| Safety | 🟡 | bash 已杀进程组、文件写有队列、可选 worktree；仍无 trust/确认/沙箱 |
| Skills | ✅ | `skills/*/SKILL.md` 目录发现，目录进 prompt，`/skill <name>` 按需加载 |
| MCP | 🟡 | stdio JSON-RPC client：initialize/tools list/call；remote/SSE 未做 |
| Observability | 🟡 | agent stats、token/cost、calls/tools/retries/compactions；无外部 telemetry |
| CI | 🟡 | 根 lint/build/test 已覆盖；本地通过，尚未 push 触发远端 CI |

规模基线：28 个源码模块、约 7,500 行；138 个测试（agent 包），全仓 301 个测试。

## 3. 目标 B 验收清单

### P0 — 不完成就不能称为“完整”

- [x] 默认 coding system prompt：工作目录、环境、工具使用纪律、编辑前先读；
- [x] 项目上下文发现：至少支持 `AGENTS.md`（或等价文件）；
- [x] DeepSeek profile：从配置/环境变量读取 key，校验 contextWindow 与 maxTokens；
- [x] overflow recovery：length/context-overflow 时省略失败尝试、压缩、重试一次；
- [x] 请求超时 + 可重试错误分类：401/400 不重试，429/5xx 退避；
- [x] 分支 leaf 持久化：`branch()` 后直接退出，resume 仍回到新分支；
- [x] 一条 SSE fixture 端到端测试；
- [x] 一条真实 DeepSeek 手动 smoke（`examples/run.ts "Reply with exactly: OK"` 返回 OK）。

### P1 — 日常使用体验

- [x] `@file` 文件引用 + `prompts/*.md` 模板；
- [x] session export（JSONL / Markdown）；
- [x] bash 进程组清理 + 文件 mutation 队列；
- [x] 会话名称/标签；`/status` 显示 profile/key/baseURL 来源；
- [x] headless JSON 评估后明确暂不做（TUI 已覆盖当前使用方式）。

### P2 — 差异化与硬化

- [x] skills：`SKILL.md` 发现、prompt 目录、`/skill` 按需加载；
- [x] MCP stdio：initialize、tools/list、tools/call、工具注册与清理；
- [x] team worktree 隔离、worker session/transcript 持久化、roster/tasks/messages 恢复；
- [x] token/cost 预算与 agent stats（calls/tools/retries/compactions）；
- [x] 崩溃恢复（torn JSONL）与大输出压测；外部 telemetry 暂缓。

## 4. 已知风险（仍未修）

- compaction 的 `readFiles` / `modifiedFiles` 只从本次被压缩消息提取，不合并上一次 checkpoint。
- 文件 mutation 队列只保护单进程；跨进程同时写同一文件仍可能覆盖。
- team 默认共享 cwd；只有开启 `worktrees: true` 才为 worker 创建隔离 worktree，重启后不重建 worktree。
- `summaries()` 每次扫描全部 JSONL；没有 session header/version/lock。
- MCP 只覆盖 stdio；remote/SSE transport 未实现。
- team 恢复不会重建 git worktree；原 worktree 路径不存在时 worker 回到普通 cwd。
- 外部 telemetry 未实现；本地 `agent.stats` 已覆盖 token/cost/counters。

## 5. 基线命令

```sh
yarn test agent        # 138 passed
yarn test              # 301 passed in the whole workspace
yarn build agent       # esbuild + tsc
yarn lint              # scans packages
npx tsc --noEmit -p packages/agent
```

## 6. Phase 0 基线的意义

- **没有提交/CI**：约 6,000 行改动不可见，回归无法拦截；CI 的 publish 步骤也可能误发布新包。
  本次已把包标为 `private: true`，并让根 lint 真正扫描 `packages`。
- **没有能力矩阵**：后续容易把“补功能”做成无边界扩张，最后仍然不是完整 agent。
- **没有验收标准**：无法判断“完整”是否达成，也无法向他人证明完成度。
- **没有基线证据**：性能、上下文、稳定性问题没有对照，改动容易反复。

Phase 0 本身不改变 agent 行为，只把已有成果固化成可回归、可度量、可继续迭代的基线。随后完成的 P0 项都建立在这个基线之上。
