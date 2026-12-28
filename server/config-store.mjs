import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import { dirname, join, resolve } from 'node:path'

const MAX_PROMPT_CHARS = 8000
const MAX_MODEL_CHARS = 128
const ALLOWED_EFFORTS = new Set(['', 'low', 'medium', 'high', 'xhigh'])
const ALLOWED_SANDBOXES = new Set(['workspace-write', 'read-only'])

export const DEFAULT_SETTINGS = {
  version: 1,
  default_model: '',
  models: {
    analyze: '',
    run: '',
    review: ''
  },
  reasoning_effort: '',
  profile: '',
  default_sandbox: 'workspace-write',
  timeouts: {
    analyze_sec: 180,
    run_sec: 300,
    review_sec: 180
  },
  max_output_chars: 6000,
  prompts: {
    global_prefix: '',
    analyze:
      'Keep your final answer concise (<=12 bullets) with exact file paths, root causes, and concrete next steps. Do not modify any files.',
    run:
      'Focus strictly on the requested scope. Run relevant verification checks and summarize changes, edited files, and test outcomes concisely.',
    review: '',
    resume: ''
  }
}

function getDataDirLocal(pluginRoot) {
  const raw = (process.env.CODEX_BRIDGE_DATA_DIR || '').trim()
  if (raw && !raw.includes('${')) {
    return resolve(raw)
  }
  return join(pluginRoot, '.data')
}

export function getSettingsPath(pluginRoot) {
  return join(getDataDirLocal(pluginRoot), 'settings.json')
}

function cloneDefaults() {
  return {
    version: DEFAULT_SETTINGS.version,
    default_model: DEFAULT_SETTINGS.default_model,
    models: { ...DEFAULT_SETTINGS.models },
    reasoning_effort: DEFAULT_SETTINGS.reasoning_effort,
    profile: DEFAULT_SETTINGS.profile,
    default_sandbox: DEFAULT_SETTINGS.default_sandbox,
    timeouts: { ...DEFAULT_SETTINGS.timeouts },
    max_output_chars: DEFAULT_SETTINGS.max_output_chars,
    prompts: { ...DEFAULT_SETTINGS.prompts }
  }
}

function cleanString(value, maxLen) {
  if (typeof value !== 'string') return ''
  return value.trim().slice(0, maxLen)
}

function cleanPrompt(value) {
  if (typeof value !== 'string') return ''
  return value.replace(/\r\n/g, '\n').slice(0, MAX_PROMPT_CHARS)
}

function clampInt(value, fallback, min, max) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, Math.min(max, Math.round(n)))
}

export function sanitizeSettings(input, base = DEFAULT_SETTINGS) {
  const src = input && typeof input === 'object' ? input : {}
  const srcModels = src.models && typeof src.models === 'object' ? src.models : {}
  const srcTimeouts = src.timeouts && typeof src.timeouts === 'object' ? src.timeouts : {}
  const srcPrompts = src.prompts && typeof src.prompts === 'object' ? src.prompts : {}

  const has = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key)

  const effortRaw = has(src, 'reasoning_effort') ? cleanString(src.reasoning_effort, 16).toLowerCase() : base.reasoning_effort
  const sandboxRaw = has(src, 'default_sandbox') ? cleanString(src.default_sandbox, 32).toLowerCase() : base.default_sandbox

  return {
    version: 1,
    default_model: has(src, 'default_model') ? cleanString(src.default_model, MAX_MODEL_CHARS) : base.default_model,
    models: {
      analyze: has(srcModels, 'analyze') ? cleanString(srcModels.analyze, MAX_MODEL_CHARS) : base.models.analyze,
      run: has(srcModels, 'run') ? cleanString(srcModels.run, MAX_MODEL_CHARS) : base.models.run,
      review: has(srcModels, 'review') ? cleanString(srcModels.review, MAX_MODEL_CHARS) : base.models.review
    },
    reasoning_effort: ALLOWED_EFFORTS.has(effortRaw) ? effortRaw : base.reasoning_effort,
    profile: has(src, 'profile') ? cleanString(src.profile, 64) : base.profile,
    default_sandbox: ALLOWED_SANDBOXES.has(sandboxRaw) ? sandboxRaw : base.default_sandbox,
    timeouts: {
      analyze_sec: has(srcTimeouts, 'analyze_sec')
        ? clampInt(srcTimeouts.analyze_sec, base.timeouts.analyze_sec, 10, 1800)
        : base.timeouts.analyze_sec,
      run_sec: has(srcTimeouts, 'run_sec')
        ? clampInt(srcTimeouts.run_sec, base.timeouts.run_sec, 10, 1800)
        : base.timeouts.run_sec,
      review_sec: has(srcTimeouts, 'review_sec')
        ? clampInt(srcTimeouts.review_sec, base.timeouts.review_sec, 10, 1800)
        : base.timeouts.review_sec
    },
    max_output_chars: has(src, 'max_output_chars')
      ? clampInt(src.max_output_chars, base.max_output_chars, 500, 24000)
      : base.max_output_chars,
    prompts: {
      global_prefix: has(srcPrompts, 'global_prefix') ? cleanPrompt(srcPrompts.global_prefix) : base.prompts.global_prefix,
      analyze: has(srcPrompts, 'analyze') ? cleanPrompt(srcPrompts.analyze) : base.prompts.analyze,
      run: has(srcPrompts, 'run') ? cleanPrompt(srcPrompts.run) : base.prompts.run,
      review: has(srcPrompts, 'review') ? cleanPrompt(srcPrompts.review) : base.prompts.review,
      resume: has(srcPrompts, 'resume') ? cleanPrompt(srcPrompts.resume) : base.prompts.resume
    }
  }
}

function writeSettingsAtomic(filePath, settings) {
  mkdirSync(dirname(filePath), { recursive: true })
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(tmpPath, `${JSON.stringify(settings, null, 2)}\n`, 'utf8')
  renameSync(tmpPath, filePath)
}

export function loadSettings(pluginRoot) {
  const filePath = getSettingsPath(pluginRoot)
  if (!existsSync(filePath)) {
    return cloneDefaults()
  }
  try {
    const raw = JSON.parse(readFileSync(filePath, 'utf8'))
    return sanitizeSettings(raw, cloneDefaults())
  } catch {
    return cloneDefaults()
  }
}

export function saveSettings(pluginRoot, input) {
  const current = loadSettings(pluginRoot)
  const next = sanitizeSettings(input, current)
  const filePath = getSettingsPath(pluginRoot)
  writeSettingsAtomic(filePath, next)
  return { settings: next, settings_path: filePath }
}

export function resetSettings(pluginRoot, section = 'all') {
  const current = loadSettings(pluginRoot)
  const defaults = cloneDefaults()
  let next
  if (section === 'models') {
    next = {
      ...current,
      default_model: defaults.default_model,
      models: { ...defaults.models },
      reasoning_effort: defaults.reasoning_effort,
      profile: defaults.profile,
      default_sandbox: defaults.default_sandbox,
      timeouts: { ...defaults.timeouts },
      max_output_chars: defaults.max_output_chars
    }
  } else if (section === 'prompts') {
    next = {
      ...current,
      prompts: { ...defaults.prompts }
    }
  } else {
    next = defaults
  }
  const filePath = getSettingsPath(pluginRoot)
  writeSettingsAtomic(filePath, next)
  return { settings: next, settings_path: filePath }
}

function getCodexHome() {
  const custom = (process.env.CODEX_HOME || '').trim()
  return custom ? resolve(custom) : join(os.homedir(), '.codex')
}

/**
 * Discover non-secret metadata from ~/.codex (or $CODEX_HOME).
 * Never reads or returns API keys, tokens, base URLs, or provider credentials.
 */
export function discoverCodexMetadata() {
  const codexHome = getCodexHome()
  let configDefaultModel = ''
  let configReasoningEffort = ''
  const profiles = []
  const suggestedMap = new Map()

  const addModel = (slug, displayName, source) => {
    const s = cleanString(slug, MAX_MODEL_CHARS)
    if (!s || suggestedMap.has(s)) return
    suggestedMap.set(s, {
      slug: s,
      display_name: cleanString(displayName, MAX_MODEL_CHARS) || s,
      source
    })
  }

  // Extract ONLY safe top-level keys and [profiles.<name>] headers from config.toml.
  const configPath = join(codexHome, 'config.toml')
  if (existsSync(configPath)) {
    try {
      const content = readFileSync(configPath, 'utf8')
      let inTopLevel = true
      for (const rawLine of content.split(/\r?\n/)) {
        const line = rawLine.trim()
        if (!line || line.startsWith('#')) continue
        const secMatch = line.match(/^\[([^\[\]]+)\]\s*$/)
        if (secMatch) {
          inTopLevel = false
          const secName = secMatch[1].trim()
          const profMatch = secName.match(/^profiles\.([A-Za-z0-9._-]+|"[^"]+"|'[^']+')$/)
          if (profMatch) {
            const cleaned = profMatch[1].replace(/^['"]|['"]$/g, '')
            if (cleaned && !profiles.includes(cleaned)) profiles.push(cleaned)
          }
          continue
        }
        if (!inTopLevel) continue
        const modelMatch = line.match(/^model\s*=\s*(?:"([^"]+)"|'([^']+)')/)
        if (modelMatch && !configDefaultModel) {
          configDefaultModel = cleanString(modelMatch[1] || modelMatch[2], MAX_MODEL_CHARS)
          continue
        }
        const effortMatch = line.match(/^model_reasoning_effort\s*=\s*(?:"([^"]+)"|'([^']+)')/)
        if (effortMatch && !configReasoningEffort) {
          configReasoningEffort = cleanString(effortMatch[1] || effortMatch[2], 16).toLowerCase()
        }
      }
    } catch {
      // ignore unreadable config.toml
    }
  }

  if (configDefaultModel) {
    addModel(configDefaultModel, `${configDefaultModel} (config.toml)`, 'config')
  }

  // Read cached model catalog slugs/display_names only.
  const cachePath = join(codexHome, 'models_cache.json')
  if (existsSync(cachePath)) {
    try {
      const parsed = JSON.parse(readFileSync(cachePath, 'utf8'))
      if (Array.isArray(parsed?.models)) {
        for (const item of parsed.models) {
          if (item && typeof item === 'object' && item.slug) {
            addModel(item.slug, item.display_name || item.slug, 'cache')
          } else if (typeof item === 'string') {
            addModel(item, item, 'cache')
          }
        }
      }
    } catch {
      // ignore invalid cache
    }
  }

  return {
    config_default_model: configDefaultModel,
    config_reasoning_effort: configReasoningEffort,
    profiles,
    suggested_models: [...suggestedMap.values()]
  }
}

export function composePrompt(userPrompt, globalPrefix, modePrompt) {
  const parts = []
  const gp = typeof globalPrefix === 'string' ? globalPrefix.trim() : ''
  const mp = typeof modePrompt === 'string' ? modePrompt.trim() : ''
  const up = typeof userPrompt === 'string' ? userPrompt.trim() : ''
  if (gp) parts.push(gp)
  if (mp) parts.push(mp)
  if (up) parts.push(up)
  return parts.join('\n\n')
}
