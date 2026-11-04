/**
 * File-backed settings. A config directory holds `model.json` (the model
 * profile: provider, model id, base URL, context window, output cap) and
 * `auth.json` (provider → credential). Missing files fall back to inline
 * plugin config, so tests and embedders can run without touching disk.
 *
 * @module @cordisjs/plugin-agent/settings
 */

import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { Context, Service } from 'cordis'
import type { ModelPricing } from './types.ts'

/** One model route and its request limits. */
export interface ModelProfile {
  provider: string
  model: string
  /** Provider endpoint root, e.g. `https://api.deepseek.com/v1`. */
  baseURL?: string
  /** Maximum combined request and response context in tokens. */
  contextWindow?: number
  /** Per-request output-token cap. */
  maxTokens?: number
  temperature?: number
  /** Per-attempt request timeout; `0` disables it. */
  requestTimeoutMs?: number
  /** Optional pricing used for usage cost accounting. */
  pricing?: ModelPricing
}

/** Provider route → credential. The keys `*` and `default` are fallbacks. */
export type AuthStore = Record<string, string>

export interface SettingsConfig {
  /** Directory holding the config files. Defaults to `process.cwd()`. */
  dir?: string
  /** Model file name. Default `model.json`. */
  modelFile?: string
  /** Credential file name. Default `auth.json`. */
  authFile?: string
  /** Inline profile, merged over (and used when missing) the file. */
  model?: Partial<ModelProfile>
  /** Inline credentials; explicit entries win over the file. */
  auth?: AuthStore
  /** Environment used for credential/base-URL fallbacks. Default `process.env`. */
  env?: NodeJS.ProcessEnv
}

/** Result of a synchronous config read. */
export interface LoadedSettings {
  model: ModelProfile
  auth: AuthStore
  /** Whether a `model.json` (or inline profile) supplied the profile. */
  loaded: boolean
}

const EMPTY_MODEL: ModelProfile = { provider: '', model: '' }

/** DeepSeek and OpenAI endpoints when the profile omits `baseURL`. */
const DEFAULT_BASE_URLS: Record<string, string> = {
  deepseek: 'https://api.deepseek.com/v1',
  openai: 'https://api.openai.com/v1',
}

/** Environment variable each supported provider uses for its API key. */
const DEFAULT_KEY_ENV: Record<string, string> = {
  deepseek: 'DEEPSEEK_API_KEY',
  openai: 'OPENAI_API_KEY',
}

function providerEnvPrefix(provider: string): string {
  return provider.trim().toUpperCase().replace(/[^A-Z0-9]+/g, '_')
}

/**
 * Read a config directory. Tolerant by design: absent files yield empty
 * defaults so the service can mount before the user writes them.
 */
export function loadSettings(config: SettingsConfig = {}): LoadedSettings {
  const dir = config.dir ?? process.cwd()
  let model: ModelProfile | undefined
  let loaded = false

  const modelPath = resolve(dir, config.modelFile ?? 'model.json')
  if (existsSync(modelPath)) {
    model = normalizeModel(JSON.parse(readFileSync(modelPath, 'utf8')))
    loaded = true
  }
  if (config.model) {
    model = { ...(model ?? EMPTY_MODEL), ...defined(config.model) }
    loaded = true
  }

  let auth: AuthStore = {}
  const authPath = resolve(dir, config.authFile ?? 'auth.json')
  if (existsSync(authPath)) {
    auth = normalizeAuth(JSON.parse(readFileSync(authPath, 'utf8')))
  }
  auth = { ...auth, ...config.auth }

  const resolved = model ?? EMPTY_MODEL
  if (loaded) validateModelProfile(resolved)
  return { model: resolved, auth, loaded }
}

/** Fail early on nonsensical model limits instead of sending a broken request. */
export function validateModelProfile(model: ModelProfile): void {
  if (model.contextWindow !== undefined) {
    if (!Number.isFinite(model.contextWindow) || model.contextWindow <= 0) {
      throw new Error('model contextWindow must be a positive number')
    }
  }
  if (model.maxTokens !== undefined) {
    if (!Number.isFinite(model.maxTokens) || model.maxTokens < 0) {
      throw new Error('model maxTokens must be zero or a positive number')
    }
  }
  if (model.contextWindow !== undefined && model.maxTokens !== undefined
    && model.maxTokens > 0 && model.maxTokens >= model.contextWindow) {
    throw new Error('model maxTokens must be smaller than contextWindow')
  }
  if (model.requestTimeoutMs !== undefined
    && (!Number.isFinite(model.requestTimeoutMs) || model.requestTimeoutMs < 0)) {
    throw new Error('model requestTimeoutMs must be zero or a positive number')
  }
  if (model.temperature !== undefined
    && (!Number.isFinite(model.temperature) || model.temperature < 0 || model.temperature > 2)) {
    throw new Error('model temperature must be between 0 and 2')
  }
  for (const [key, value] of Object.entries(model.pricing ?? {})) {
    if (!Number.isFinite(value) || value < 0) throw new Error(`model pricing.${key} must be a non-negative number`)
  }
}

/** Accept either a single profile or `{ models: [...], default }`. */
function normalizeModel(raw: any): ModelProfile {
  let value = raw
  if (raw && typeof raw === 'object' && Array.isArray(raw.models)) {
    value = raw.default !== undefined
      ? raw.models.find((item: any) => item?.model === raw.default || item?.id === raw.default) ?? raw.models[0]
      : raw.models[0]
  }
  if (!value || typeof value !== 'object') return { ...EMPTY_MODEL }
  return {
    provider: String(value.provider ?? ''),
    model: String(value.model ?? value.id ?? ''),
    ...value.baseURL === undefined ? {} : { baseURL: String(value.baseURL) },
    ...value.contextWindow === undefined ? {} : { contextWindow: Number(value.contextWindow) },
    ...value.maxTokens === undefined ? {} : { maxTokens: Number(value.maxTokens) },
    ...value.temperature === undefined ? {} : { temperature: Number(value.temperature) },
    ...value.requestTimeoutMs === undefined ? {} : { requestTimeoutMs: Number(value.requestTimeoutMs) },
    ...normalizePricing(value.pricing) === undefined ? {} : { pricing: normalizePricing(value.pricing) },
  }
}

function normalizePricing(raw: any): ModelPricing | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const pricing: ModelPricing = {}
  for (const key of ['inputPerMillion', 'outputPerMillion', 'cacheReadPerMillion', 'cacheWritePerMillion'] as const) {
    const value = Number(raw[key])
    if (raw[key] !== undefined && Number.isFinite(value)) pricing[key] = value
  }
  return Object.keys(pricing).length > 0 ? pricing : undefined
}

/** Accept a provider map, a single `{ apiKey }`, or a bare string. */
function normalizeAuth(raw: any): AuthStore {
  if (typeof raw === 'string') return { '*': raw }
  if (!raw || typeof raw !== 'object') return {}
  const store: AuthStore = {}
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value === 'string') store[key === 'apiKey' ? '*' : key] = value
  }
  return store
}

function defined<T extends object>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as T
}

/** Loaded model profile and credentials shared by adapters and agents. */
export class SettingsService extends Service {
  readonly model: ModelProfile
  readonly auth: AuthStore
  readonly loaded: boolean
  private readonly env: NodeJS.ProcessEnv

  constructor(ctx: Context, config: SettingsConfig = {}) {
    super(ctx, 'settings')
    const settings = loadSettings(config)
    this.model = settings.model
    this.auth = settings.auth
    this.loaded = settings.loaded
    this.env = config.env ?? process.env
  }

  /** Credential for a provider route, honoring config then environment fallbacks. */
  apiKey(provider = this.model.provider): string | undefined {
    const direct = this.auth[provider] ?? this.auth['*'] ?? this.auth['default']
    if (direct) return direct
    const envName = DEFAULT_KEY_ENV[provider] ?? `${providerEnvPrefix(provider)}_API_KEY`
    if (envName && this.env[envName]) return this.env[envName]
    // Convenience: a single stored credential serves every provider route.
    const entries = Object.values(this.auth)
    return entries.length === 1 ? entries[0] : undefined
  }

  baseURL(provider = this.model.provider): string | undefined {
    if (this.model.provider === provider && this.model.baseURL) return this.model.baseURL
    const envName = `${providerEnvPrefix(provider)}_BASE_URL`
    if (this.env[envName]) return this.env[envName]
    return DEFAULT_BASE_URLS[provider]
  }

  /** Human-readable credential source for `/status`; never returns the key. */
  keySource(provider = this.model.provider): string {
    if (this.auth[provider]) return 'auth'
    if (this.auth['*']) return 'auth:*'
    if (this.auth['default']) return 'auth:default'
    const envName = DEFAULT_KEY_ENV[provider] ?? `${providerEnvPrefix(provider)}_API_KEY`
    if (envName && this.env[envName]) return `env:${envName}`
    const entries = Object.values(this.auth)
    return entries.length === 1 ? 'auth:single' : 'missing'
  }

  /** Human-readable base-URL source for `/status`. */
  baseURLSource(provider = this.model.provider): string {
    if (this.model.provider === provider && this.model.baseURL) return 'model'
    const envName = `${providerEnvPrefix(provider)}_BASE_URL`
    if (this.env[envName]) return `env:${envName}`
    return DEFAULT_BASE_URLS[provider] ? 'default' : 'adapter'
  }

  /** The loaded profile, failing loudly when none was configured. */
  requireModel(): ModelProfile {
    if (!this.model.provider || !this.model.model) {
      throw new Error(
        'no model configured: provide model.json with { provider, model } or pass SettingsConfig.model',
      )
    }
    validateModelProfile(this.model)
    return this.model
  }
}

export default SettingsService
