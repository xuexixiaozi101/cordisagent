import { describe, expect, it } from 'vitest'
import { Context } from 'cordis'
import { ToolsService, mcpServers } from '../src/index.js'

const SERVER = `
const readline = require('node:readline')
const rl = readline.createInterface({ input: process.stdin })
const send = value => process.stdout.write(JSON.stringify(value) + '\\n')
rl.on('line', line => {
  let message
  try { message = JSON.parse(line) } catch { return }
  if (message.method === 'initialize') {
    send({ jsonrpc: '2.0', id: message.id, result: {
      protocolVersion: '2024-11-05',
      capabilities: { tools: {} },
      serverInfo: { name: 'fake', version: '1' },
    } })
  } else if (message.method === 'tools/list') {
    send({ jsonrpc: '2.0', id: message.id, result: { tools: [{
      name: 'echo',
      description: 'Echo text',
      inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
    }] } })
  } else if (message.method === 'tools/call') {
    send({ jsonrpc: '2.0', id: message.id, result: {
      content: [{ type: 'text', text: 'echo:' + message.params.arguments.text }],
    } })
  }
})
`

describe('mcp', () => {
  it('initializes a stdio server and registers its tools', async () => {
    const ctx = new Context()
    await ctx.plugin(ToolsService)
    await ctx.plugin(mcpServers, {
      servers: [{
        name: 'fake',
        command: process.execPath,
        args: ['-e', SERVER],
      }],
    })

    const tool = ctx.tools.get('mcp__fake__echo')
    expect(tool).toBeDefined()
    expect(tool?.description).toBe('Echo text')

    const result = await ctx.tools.execute(
      { type: 'tool-call', id: 'c1', name: 'mcp__fake__echo', arguments: '{"text":"hi"}' },
      { agent: undefined as never, signal: new AbortController().signal, callId: 'c1' },
    )
    expect(result.isError).toBeFalsy()
    expect(result.content).toBe('echo:hi')
    await ctx.fiber.dispose()
  })
})
