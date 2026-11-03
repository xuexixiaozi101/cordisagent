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
}

/** Result of a synchronous config read. */
export interface LoadedSettings {
  model: ModelProfile
  auth: AuthStore
  /** Whether a `model.json` (or inline profile) supplied the profile. */
  loaded: boolean
}

const EMPTY_MODEL: ModelProfile = { provider: '', model: '' }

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

  return { model: model ?? EMPTY_MODEL, auth, loaded }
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
  }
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

  constructor(ctx: Context, config: SettingsConfig = {}) {
    super(ctx, 'settings')
    const settings = loadSettings(config)
    this.model = settings.model
    this.auth = settings.auth
    this.loaded = settings.loaded
  }

  /** Credential for a provider route, honoring `*`/`default` and single-entry fallbacks. */
  apiKey(provider = this.model.provider): string | undefined {
    const direct = this.auth[provider] ?? this.auth['*'] ?? this.auth['default']
    if (direct) return direct
    // Convenience: a single stored credential serves every provider route.
    const entries = Object.values(this.auth)
    return entries.length === 1 ? entries[0] : undefined
  }

  baseURL(provider = this.model.provider): string | undefined {
    return this.model.provider === provider ? this.model.baseURL : undefined
  }

  /** The loaded profile, failing loudly when none was configured. */
  requireModel(): ModelProfile {
    if (!this.model.provider || !this.model.model) {
      throw new Error(
        'no model configured: provide model.json with { provider, model } or pass SettingsConfig.model',
      )
    }
    return this.model
  }
}

export default SettingsService
