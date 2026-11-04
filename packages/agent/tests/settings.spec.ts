import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from 'cordis'
import { SettingsService, loadSettings } from '../src/index.js'

const dirs: string[] = []

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'agent-settings-'))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('settings', () => {
  it('loads model.json and auth.json', () => {
    const dir = tempDir()
    writeFileSync(join(dir, 'model.json'), JSON.stringify({
      provider: 'deepseek',
      model: 'deepseek-chat',
      baseURL: 'https://api.deepseek.com/v1',
      contextWindow: 65536,
      maxTokens: 8192,
    }))
    writeFileSync(join(dir, 'auth.json'), JSON.stringify({ deepseek: 'sk-1' }))

    const settings = loadSettings({ dir })
    expect(settings.loaded).toBe(true)
    expect(settings.model).toEqual({
      provider: 'deepseek',
      model: 'deepseek-chat',
      baseURL: 'https://api.deepseek.com/v1',
      contextWindow: 65536,
      maxTokens: 8192,
    })
    expect(settings.auth).toEqual({ deepseek: 'sk-1' })
  })

  it('selects a named default from a models array', () => {
    const dir = tempDir()
    writeFileSync(join(dir, 'model.json'), JSON.stringify({
      default: 'deepseek-reasoner',
      models: [
        { provider: 'deepseek', model: 'deepseek-chat' },
        { provider: 'deepseek', model: 'deepseek-reasoner', contextWindow: 131072 },
      ],
    }))

    const settings = loadSettings({ dir })
    expect(settings.model.model).toBe('deepseek-reasoner')
    expect(settings.model.contextWindow).toBe(131072)
  })

  it('falls back to inline config and normalizes apiKey', () => {
    const dir = tempDir()
    const settings = loadSettings({
      dir,
      model: { provider: 'openai', model: 'gpt-4o' },
      auth: { openai: 'sk-inline' },
    })
    expect(settings.model.provider).toBe('openai')
    expect(settings.auth.openai).toBe('sk-inline')

    const normalized = loadSettings({ dir: tempDir(), auth: undefined })
    expect(normalized.model).toEqual({ provider: '', model: '' })
  })

  it('exposes credentials with fallbacks', async () => {
    const ctx = new Context()
    await ctx.plugin(SettingsService, {
      dir: tempDir(),
      model: { provider: 'deepseek', model: 'deepseek-chat' },
      auth: { deepseek: 'sk-ds', '*': 'sk-fallback' },
    })
    expect(ctx.settings.apiKey('deepseek')).toBe('sk-ds')
    expect(ctx.settings.apiKey('other')).toBe('sk-fallback')
    expect(ctx.settings.requireModel().model).toBe('deepseek-chat')
    await ctx.fiber.dispose()
  })

  it('uses provider environment variables and the DeepSeek default base URL', async () => {
    const ctx = new Context()
    await ctx.plugin(SettingsService, {
      dir: tempDir(),
      model: { provider: 'deepseek', model: 'deepseek-chat' },
      env: { DEEPSEEK_API_KEY: 'sk-env' },
    })
    expect(ctx.settings.apiKey('deepseek')).toBe('sk-env')
    expect(ctx.settings.keySource('deepseek')).toBe('env:DEEPSEEK_API_KEY')
    expect(ctx.settings.baseURL('deepseek')).toBe('https://api.deepseek.com/v1')
    expect(ctx.settings.baseURLSource('deepseek')).toBe('default')
    await ctx.fiber.dispose()

    const proxy = new Context()
    await proxy.plugin(SettingsService, {
      dir: tempDir(),
      model: { provider: 'deepseek', model: 'deepseek-chat' },
      env: { DEEPSEEK_API_KEY: 'sk-env', DEEPSEEK_BASE_URL: 'https://proxy.test/v1' },
    })
    expect(proxy.settings.baseURL('deepseek')).toBe('https://proxy.test/v1')
    expect(proxy.settings.baseURLSource('deepseek')).toBe('env:DEEPSEEK_BASE_URL')
    await proxy.fiber.dispose()
  })

  it('prefers a stored credential over the environment', async () => {
    const ctx = new Context()
    await ctx.plugin(SettingsService, {
      dir: tempDir(),
      model: { provider: 'deepseek', model: 'deepseek-chat' },
      auth: { deepseek: 'sk-file' },
      env: { DEEPSEEK_API_KEY: 'sk-env' },
    })
    expect(ctx.settings.apiKey('deepseek')).toBe('sk-file')
    expect(ctx.settings.keySource('deepseek')).toBe('auth')
    await ctx.fiber.dispose()
  })

  it('rejects invalid context and output limits', () => {
    expect(() => loadSettings({
      dir: tempDir(),
      model: { provider: 'deepseek', model: 'deepseek-chat', contextWindow: 100, maxTokens: 200 },
    })).toThrow(/smaller than contextWindow/)
    expect(() => loadSettings({
      dir: tempDir(),
      model: { provider: 'deepseek', model: 'deepseek-chat', contextWindow: 0 },
    })).toThrow(/contextWindow/)
  })

  it('uses a lone credential for a mismatched provider name', async () => {
    const ctx = new Context()
    await ctx.plugin(SettingsService, {
      dir: tempDir(),
      model: { provider: 'jiyuan', model: 'deepseek-flash' },
      auth: { deepseek: 'sk-only' },
    })
    expect(ctx.settings.apiKey()).toBe('sk-only')
    expect(ctx.settings.apiKey('anything')).toBe('sk-only')
    await ctx.fiber.dispose()
  })

  it('fails loudly when no model is configured', async () => {
    const ctx = new Context()
    await ctx.plugin(SettingsService, { dir: tempDir() })
    expect(() => ctx.settings.requireModel()).toThrow(/no model configured/)
    await ctx.fiber.dispose()
  })
})
