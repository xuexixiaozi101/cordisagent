/**
 * Run one agent turn against the model configured in `examples/model.json`.
 *
 * Usage:
 *   cp packages/agent/examples/auth.example.json packages/agent/examples/auth.json
 *   $EDITOR packages/agent/examples/auth.json   # fill in your API key
 *   node --import tsx packages/agent/examples/run.ts "your prompt"
 */
import { join } from 'node:path'
import { Context } from 'cordis'
import { builtinTools, loadMcpConfig, mountHarness, OpenAIAdapterPlugin } from '../src/index.ts'

const dir = import.meta.dirname
const prompt = process.argv.slice(2).join(' ') || 'What time is it? Use the get_time tool.'

const ctx = new Context()
await mountHarness(ctx, {
  settings: { dir },
  sessions: { dir: `${dir}/.sessions` },
  mcp: loadMcpConfig(join(process.cwd(), 'mcp.json')),
})

await ctx.plugin(builtinTools, { cwd: process.cwd() })

await ctx.plugin(OpenAIAdapterPlugin)

const agent = ctx.agents.create({})
ctx.on('agent/assistant-stream', (_agent, frame) => {
  if (frame.type === 'chunk' && frame.chunk?.type === 'text-delta') {
    process.stdout.write(frame.chunk.text)
  }
})
ctx.on('agent/error', (_agent, error) => {
  process.stderr.write(`\n[error] ${error instanceof Error ? error.message : String(error)}\n`)
})
ctx.on('agent/turn-end', (_agent, _turn, reason) => {
  if (reason !== 'completed') process.stderr.write(`[turn ${reason}]\n`)
})

agent.send(prompt)
await agent.whenIdle()
process.stdout.write('\n')

await ctx.fiber.dispose()
