import { homedir as osHomedir } from 'node:os'
import path from 'node:path'
import { INJECT_CATEGORIES, INJECT_SCOPES, RECALL_MODES } from './recall-options.js'

/** Defaults for the host-only bundle. All limits are deliberately finite. */
export const DEFAULT_CONFIG = Object.freeze({
  memoryDir: '~/.dsh/memory',
  provider: '',
  model: '',
  reasoningEffort: '',
  maxTokens: 2048,
  temperature: 0.1,
  timeoutMs: 60_000,
  maxInputChars: 40_000,
  maxExistingChars: 60_000,
  maxAttempts: 2,
  maxQueue: 100,
  userSourceKinds: Object.freeze(['user', 'goal']),
  recallMode: 'inject',
  injectScope: 'both',
  injectCategories: Object.freeze([...INJECT_CATEGORIES]),
  injectMaxChars: 6000,
})

const CONFIG_KEYS = new Set(Object.keys(DEFAULT_CONFIG))

function integerInRange(name, value, min, max) {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new TypeError(`dsh-memory: ${name} must be an integer from ${min} through ${max}`)
  }
  return value
}

function optionalString(name, value) {
  if (value === undefined || value === null) return ''
  if (typeof value !== 'string') throw new TypeError(`dsh-memory: ${name} must be a string`)
  return value.trim()
}

function expandHome(value, homedir) {
  if (value === '~') return homedir
  if (value.startsWith('~/') || value.startsWith('~\\')) return path.join(homedir, value.slice(2))
  return value
}

function enumValue(name, value, allowed) {
  if (typeof value !== 'string' || !allowed.includes(value)) {
    throw new TypeError(`dsh-memory: ${name} must be one of ${allowed.join(', ')}`)
  }
  return value
}

/**
 * Validate the Loader config and materialize every default. The plugin is plain
 * JavaScript, so it validates its own config instead of exporting a
 * schemastery schema.
 *
 * @param {Record<string, unknown> | undefined} input raw row config.
 * @param {{ homedir?: string }} [env] environment used for `~` expansion and tests.
 * @returns {Readonly<Record<string, unknown>>} detached immutable config.
 */
export function resolveConfig(input = {}, env = {}) {
  if (input === undefined || input === null) input = {}
  if (typeof input !== 'object' || Array.isArray(input)) {
    throw new TypeError('dsh-memory: config must be an object')
  }
  for (const key of Object.keys(input)) {
    if (!CONFIG_KEYS.has(key)) throw new TypeError(`dsh-memory: unknown config key "${key}"`)
  }
  const merged = { ...DEFAULT_CONFIG, ...input }
  const homedir = env.homedir ?? osHomedir()

  const memoryDirInput = optionalString('memoryDir', merged.memoryDir)
  if (memoryDirInput.length === 0) throw new TypeError('dsh-memory: memoryDir must not be empty')
  const memoryDir = path.resolve(expandHome(memoryDirInput, homedir))

  const provider = optionalString('provider', merged.provider)
  const model = optionalString('model', merged.model)
  const reasoningEffort = optionalString('reasoningEffort', merged.reasoningEffort)
  if ((provider.length === 0) !== (model.length === 0)) {
    throw new TypeError('dsh-memory: provider and model must be configured together')
  }
  if (reasoningEffort.length > 0 && provider.length === 0) {
    throw new TypeError('dsh-memory: reasoningEffort requires an explicit provider and model')
  }

  const maxTokens = integerInRange('maxTokens', merged.maxTokens, 128, 32_768)
  const timeoutMs = integerInRange('timeoutMs', merged.timeoutMs, 1_000, 600_000)
  const maxInputChars = integerInRange('maxInputChars', merged.maxInputChars, 1_000, 500_000)
  const maxExistingChars = integerInRange('maxExistingChars', merged.maxExistingChars, 1_000, 2_000_000)
  const maxAttempts = integerInRange('maxAttempts', merged.maxAttempts, 1, 5)
  const maxQueue = integerInRange('maxQueue', merged.maxQueue, 1, 10_000)

  if (typeof merged.temperature !== 'number' || !Number.isFinite(merged.temperature)
      || merged.temperature < 0 || merged.temperature > 2) {
    throw new TypeError('dsh-memory: temperature must be a finite number from 0 through 2')
  }

  if (!Array.isArray(merged.userSourceKinds) || merged.userSourceKinds.length === 0
      || merged.userSourceKinds.some(kind => typeof kind !== 'string' || kind.trim().length === 0)) {
    throw new TypeError('dsh-memory: userSourceKinds must be a non-empty array of strings')
  }
  const userSourceKinds = Object.freeze([...new Set(merged.userSourceKinds.map(kind => kind.trim()))])

  const recallMode = enumValue('recallMode', merged.recallMode, RECALL_MODES)
  const injectScope = enumValue('injectScope', merged.injectScope, INJECT_SCOPES)
  if (!Array.isArray(merged.injectCategories) || merged.injectCategories.length === 0
      || merged.injectCategories.some(category => typeof category !== 'string' || !INJECT_CATEGORIES.includes(category))) {
    throw new TypeError(`dsh-memory: injectCategories must be a non-empty array drawn from ${INJECT_CATEGORIES.join(', ')}`)
  }
  const injectCategories = Object.freeze([...new Set(merged.injectCategories)])
  const injectMaxChars = integerInRange('injectMaxChars', merged.injectMaxChars, 500, 100_000)

  return Object.freeze({
    memoryDir,
    provider,
    model,
    reasoningEffort,
    maxTokens,
    temperature: merged.temperature,
    timeoutMs,
    maxInputChars,
    maxExistingChars,
    maxAttempts,
    maxQueue,
    userSourceKinds,
    recallMode,
    injectScope,
    injectCategories,
    injectMaxChars,
  })
}
