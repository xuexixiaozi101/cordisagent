/**
 * Minimal MCP (Model Context Protocol) stdio client.
 *
 * A configured server is launched as a child process. Its `tools/list` result
 * is registered into the normal tool registry with an `mcp__<server>__<tool>`
 * name, so the agent loop and UI need no MCP-specific branches. This covers the
 * common stdio transport; remote/SSE MCP transports are out of scope.
 *
 * @module @cordisjs/plugin-agent/mcp
 */

import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import type { Context } from 'cordis'
import type { ToolDefinition, ToolResult } from './types.ts'

/** One stdio MCP server. */
export interface McpServerConfig {
  name: string
  command: string
  args?: string[]
  env?: Record<string, string>
  cwd?: string
  /** Timeout for initialize/tools/list/tools/call. Default 30s. */
  timeoutMs?: number
}

export interface McpConfig {
  servers: McpServerConfig[]
  /** Default request timeout for all servers. */
  timeoutMs?: number
}

interface McpTool {
  name: string
  description?: string
  inputSchema?: Record<string, unknown>
}

interface Pending {
  resolve: (value: any) => void
  reject: (error: Error) => void
  timer: NodeJS.Timeout
}

const DEFAULT_TIMEOUT_MS = 30_000

/** One running MCP server and its JSON-RPC request correlation. */
class McpClient {
  private child?: ChildProcessWithoutNullStreams
  private buffer = ''
  private nextId = 1
  private readonly pending = new Map<number, Pending>()
  private closed = false

  constructor(private readonly config: McpServerConfig) {}

  async start(): Promise<void> {
    this.child = spawn(this.config.command, this.config.args ?? [], {
      cwd: this.config.cwd,
      env: { ...process.env, ...this.config.env },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    this.child.stdout.on('data', (chunk: Buffer) => this.onData(chunk))
    this.child.stderr.on('data', () => {
      // MCP diagnostics are not protocol data; keep them out of stdout parsing.
    })
    this.child.on('error', error => this.failAll(error))
    this.child.on('exit', () => this.failAll(new Error(`MCP server "${this.config.name}" exited`)))

    await this.request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'cordis-agent', version: '0.0.1' },
    })
    this.notify('notifications/initialized')
  }

  async listTools(): Promise<McpTool[]> {
    const result = await this.request('tools/list', {})
    return Array.isArray(result?.tools) ? result.tools as McpTool[] : []
  }

  async callTool(name: string, args: unknown): Promise<ToolResult> {
    const result = await this.request('tools/call', { name, arguments: args ?? {} })
    const parts = Array.isArray(result?.content) ? result.content : []
    const content = parts.map((part: any) => {
      if (part?.type === 'text') return String(part.text ?? '')
      if (part?.type === 'image') return `[image${part.mimeType ? ` ${part.mimeType}` : ''} omitted]`
      if (part?.type === 'resource') return `[resource ${part.resource?.uri ?? ''} omitted]`
      return JSON.stringify(part)
    }).filter(Boolean).join('\n')
    return {
      content: content || '(MCP tool returned no text content)',
      ...result?.isError === true ? { isError: true } : {},
    }
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.failAll(new Error(`MCP server "${this.config.name}" closed`))
    try { this.child?.kill('SIGKILL') } catch {}
  }

  private request(method: string, params: unknown): Promise<any> {
    const id = this.nextId++
    const timeoutMs = this.config.timeoutMs ?? DEFAULT_TIMEOUT_MS
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`MCP request "${method}" timed out after ${timeoutMs}ms`))
      }, timeoutMs)
      timer.unref?.()
      this.pending.set(id, { resolve, reject, timer })
      try {
        this.send({ jsonrpc: '2.0', id, method, params })
      } catch (error) {
        this.pending.delete(id)
        clearTimeout(timer)
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  private notify(method: string, params?: unknown): void {
    this.send({ jsonrpc: '2.0', method, ...params === undefined ? {} : { params } })
  }

  private send(message: unknown): void {
    if (!this.child?.stdin.writable) throw new Error(`MCP server "${this.config.name}" is not writable`)
    this.child.stdin.write(`${JSON.stringify(message)}\n`)
  }

  private onData(chunk: Buffer): void {
    this.buffer += chunk.toString('utf8')
    let index: number
    while ((index = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, index).replace(/\r$/, '')
      this.buffer = this.buffer.slice(index + 1)
      if (!line.trim()) continue
      let message: any
      try {
        message = JSON.parse(line)
      } catch {
        continue
      }
      this.onMessage(message)
    }
  }

  private onMessage(message: any): void {
    if (message?.id !== undefined && this.pending.has(message.id)) {
      const pending = this.pending.get(message.id)!
      this.pending.delete(message.id)
      clearTimeout(pending.timer)
      if (message.error) pending.reject(new Error(String(message.error.message ?? 'MCP request failed')))
      else pending.resolve(message.result)
      return
    }
    // Server-initiated requests are not supported; answer so the server does
    // not block waiting for a response.
    if (message?.id !== undefined && message?.method) {
      try {
        this.send({
          jsonrpc: '2.0',
          id: message.id,
          error: { code: -32601, message: `Method not supported: ${message.method}` },
        })
      } catch {}
    }
  }

  private failAll(error: Error): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer)
      pending.reject(error)
    }
    this.pending.clear()
  }
}

function safeName(value: string): string {
  return value.replace(/[^A-Za-z0-9_-]/g, '_')
}

/** Start configured MCP servers and register their tools. */
export const mcpServers = {
  name: 'mcp',
  inject: ['tools'],
  async apply(ctx: Context, config: McpConfig = { servers: [] }): Promise<void> {
    if (!config.servers || config.servers.length === 0) return
    const clients: McpClient[] = []
    const disposers: (() => void)[] = []
    try {
      for (const server of config.servers) {
        const client = new McpClient({ ...server, timeoutMs: server.timeoutMs ?? config.timeoutMs })
        clients.push(client)
        await client.start()
        const tools = await client.listTools()
        for (const tool of tools) {
          const name = `mcp__${safeName(server.name)}__${safeName(tool.name)}`
          disposers.push(ctx.tools.register({
            name,
            description: tool.description ?? `MCP tool ${tool.name} from ${server.name}`,
            parameters: tool.inputSchema ?? { type: 'object', properties: {} },
            execute: args => client.callTool(tool.name, args),
          }))
        }
      }
      ctx.effect(() => () => {
        for (const dispose of disposers.splice(0)) dispose()
        for (const client of clients.splice(0)) client.close()
      }, 'ctx.mcp')
    } catch (error) {
      for (const dispose of disposers.splice(0)) dispose()
      for (const client of clients.splice(0)) client.close()
      throw error
    }
  },
}

/** Load an `mcp.json` file shaped like `{ "servers": [...] }`; absent files return an empty config. */
export function loadMcpConfig(file: string): McpConfig {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    return { servers: Array.isArray(parsed?.servers) ? parsed.servers : [] }
  } catch {
    return { servers: [] }
  }
}

export type { ToolDefinition }
export default mcpServers
