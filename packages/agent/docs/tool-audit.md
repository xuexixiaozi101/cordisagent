# 工具审计（P1 后）

> 对应当前源码与测试基线。旧版本中“env/stdin/cwd 被忽略、未知参数静默忽略、
> write 覆盖无 diff”的结论已经过期。

## 已确认可用

- `bash` 支持 `env`、`stdin`、`cwd`，超时/取消会返回 `exitCode` 或 signal；
- `read` / `grep` / `find` / `ls` 支持逐调用 `cwd`；
- 所有工具拒绝未知参数，并给出期望的 key 列表；
- `write` 覆盖已有文件时返回 diff；`append` 也显示新旧差异；
- `edit` 支持唯一匹配、`replaceAll`、正则与 `$1` 捕获；
- 文件类工具使用 head 截断，`bash` 使用 tail 截断；超过行/字节上限时完整输出
  落到 0600 临时文件，并在结果里给出路径；
- `read` 拒绝二进制与超大文件；`grep` / `find` / 递归 `ls` 跳过
  `node_modules` 与 `.git`。

## 仍存在的工具层缺口

- `read` 没有图片/PDF 支持；二进制文件直接报错。目标 B 使用 DeepSeek 文本模型，
  暂不阻塞，但不适合多模态场景。
- `bash` 超时/取消现在会杀整个进程组（Windows 用 taskkill /T），并在结果里写
  `timedOut: after Nms`；跨平台极端场景仍建议人工确认。
- `write`/`edit` 现在有单进程内的 `FileMutationQueue`，按 resolved path 串行；
  跨进程同时写同一文件仍可能覆盖。
- `grep` 使用 JavaScript 正则逐行扫描，不是 ripgrep；大仓库性能会明显更差。
- 只忽略 `node_modules` / `.git`，没有解析 `.gitignore`。
- MCP 通过 stdio client 接入（`mcp__server__tool`）；codemode、tool_search 和
  远程 MCP transport 尚未实现。
- 其余扩展仍依赖 `ctx.tools.register()` 的代码级注册。

## 验证方式

```sh
yarn test agent
```

覆盖在 `tests/builtin-tools.spec.ts`、`tests/output-accumulator.spec.ts`、
`tests/truncate.spec.ts`。真实 DeepSeek smoke 需要人工执行 `examples/run.ts`。
