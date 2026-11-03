/**
 * The scoped tool registry and its guarded execution pipeline. Tool schemas
 * join the model request; dispatch runs through {@link ToolsService.execute}.
 *
 * @module @cordisjs/plugin-agent/tools
 */

import { Context, Service } from 'cordis'
import type {
  ToolCallBlock,
  ToolCallContext,
  ToolDefinition,
  ToolExecutionInput,
  ToolResult,
  ToolSchema,
} from './types.ts'

export class ToolsService extends Service {
  private readonly tools = new Map<string, ToolDefinition>()

  constructor(ctx: Context) {
    super(ctx, 'tools')
  }

  /** Register a model-facing capability; disposal removes it. */
  register(tool: ToolDefinition): () => void {
    return this.ctx.effect(() => {
      if (this.tools.has(tool.name)) {
        throw new Error(`tool "${tool.name}" is already registered`)
      }
      this.tools.set(tool.name, tool)
      return () => {
        this.tools.delete(tool.name)
      }
    }, `ctx.tools.register(${tool.name})`)
  }

  get(name: string): ToolDefinition | undefined {
    return this.tools.get(name)
  }

  list(): ToolDefinition[] {
    return [...this.tools.values()]
  }

  /** Model-visible declarations in registration order. */
  schemas(): ToolSchema[] {
    return this.list().map(tool => ({
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    }))
  }

  /** Whether a call may overlap adjacent parallel-safe calls. */
  isParallel(name: string): boolean {
    return this.tools.get(name)?.parallel === true
  }

  /**
   * Guard and dispatch one model tool call. Unknown tools, invalid argument
   * JSON, and thrown bodies all settle as error results so the step can
   * continue and the model sees a paired result.
   */
  async execute(call: ToolCallBlock, context: ToolCallContext): Promise<ToolResult> {
    const tool = this.tools.get(call.name)
    if (!tool) {
      return { content: `Error: unknown tool "${call.name}"`, isError: true }
    }

    let args: unknown
    try {
      args = call.arguments ? JSON.parse(call.arguments) : {}
    } catch (error: unknown) {
      return {
        content: `Error: invalid JSON arguments for tool "${call.name}": ${errorMessage(error)}`,
        isError: true,
      }
    }

    const input: ToolExecutionInput = { ...context, name: call.name, arguments: args }
    const override = await this.ctx.serial('tools/pre-execute', input)
    if (override) {
      this.ctx.emit('tools/result', input, override)
      return override
    }

    let result: ToolResult
    try {
      result = await tool.execute(args, context)
    } catch (error: unknown) {
      result = { content: `Error: ${errorMessage(error)}`, isError: true }
    }
    if (typeof result.content !== 'string') {
      result = { content: JSON.stringify(result.content), isError: result.isError }
    }
    this.ctx.emit('tools/result', input, result)
    return result
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export default ToolsService
