/**
 * The one field list used by Host validation and the settings page. This module
 * is bundled into the browser half; it contains no Node or Harness imports.
 * Values are stored as strings/numbers/arrays, with blank fields left unset.
 */
import { INJECT_CATEGORIES, INJECT_SCOPES, RECALL_MODES } from './recall-options.js'

export { INJECT_CATEGORIES, INJECT_SCOPES, RECALL_MODES }

export const GROUPS = [
  { id: 'storage', fields: ['memoryDir'] },
  { id: 'extraction', fields: ['provider', 'model', 'reasoningEffort'] },
  { id: 'budget', fields: ['maxTokens', 'temperature', 'maxInputChars', 'maxExistingChars'] },
  { id: 'reliability', fields: ['timeoutMs', 'maxAttempts', 'maxQueue'] },
  { id: 'sources', fields: ['userSourceKinds'] },
  { id: 'recall', fields: ['recallMode', 'injectScope', 'injectCategories', 'injectMaxChars'] },
]

/** Private exact path below the connection's /api carrier. */
export const SETTINGS_ROUTE = '/api/dsh-memory/settings'
export const SETTINGS_NS = 'dsh-memory'

export const FIELDS = [
  { key: 'memoryDir', type: 'text', default: '~/.dsh/memory', optional: false },
  { key: 'provider', type: 'text', default: '', optional: true },
  { key: 'model', type: 'text', default: '', optional: true },
  { key: 'reasoningEffort', type: 'text', default: '', optional: true },
  { key: 'maxTokens', type: 'integer', default: 2048, min: 128, max: 32768 },
  { key: 'temperature', type: 'float', default: 0.1, min: 0, max: 2 },
  { key: 'maxInputChars', type: 'integer', default: 40000, min: 1000, max: 500000 },
  { key: 'maxExistingChars', type: 'integer', default: 60000, min: 1000, max: 2000000 },
  { key: 'timeoutMs', type: 'integer', default: 60000, min: 1000, max: 600000 },
  { key: 'maxAttempts', type: 'integer', default: 2, min: 1, max: 5 },
  { key: 'maxQueue', type: 'integer', default: 100, min: 1, max: 10000 },
  { key: 'userSourceKinds', type: 'sources', default: ['user', 'goal'] },
  { key: 'recallMode', type: 'select', options: RECALL_MODES, default: 'inject' },
  { key: 'injectScope', type: 'select', options: INJECT_SCOPES, default: 'both' },
  { key: 'injectCategories', type: 'multi', options: INJECT_CATEGORIES, default: [...INJECT_CATEGORIES] },
  { key: 'injectMaxChars', type: 'integer', default: 6000, min: 500, max: 100000 },
]
export const FIELD_BY_KEY = Object.fromEntries(FIELDS.map(field => [field.key, field]))

export class SettingsError extends Error {
  constructor(code, fields = {}) {
    super(code)
    this.name = 'SettingsError'
    this.code = code
    this.fields = fields
  }
}

function parseField(field, raw) {
  if (typeof raw === 'string') raw = raw.trim()
  if (field.type === 'select') {
    if (typeof raw !== 'string' || !field.options.includes(raw)) throw new Error()
    return raw
  }
  if (field.type === 'text') {
    if (typeof raw !== 'string') throw new Error()
    if (field.optional) return raw
    if (!raw || /[\\/]$/.test(raw)) throw new Error()
    return raw
  }
  if (field.type === 'sources' || field.type === 'multi') {
    const list = typeof raw === 'string' ? raw.split(/[\r\n,]+/) : raw
    if (!Array.isArray(list)) throw new Error()
    const kinds = []
    for (const entry of list) {
      if (typeof entry !== 'string') throw new Error()
      const kind = entry.trim()
      if (!kind) {
        // A trailing newline or comma in the editable text is not a new source.
        if (typeof raw === 'string') continue
        throw new Error()
      }
      if (field.type === 'multi' && !field.options.includes(kind)) throw new Error()
      if (!kinds.includes(kind)) kinds.push(kind)
    }
    if (!kinds.length) throw new Error()
    return kinds
  }
  const value = typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : raw
  if (typeof raw === 'string' && raw.trim() === '') throw new Error()
  if (typeof value !== 'number' || !Number.isFinite(value)
      || value < field.min || value > field.max
      || field.type === 'integer' && !Number.isSafeInteger(value)) throw new Error()
  return value
}

/** Validate fields without rewriting any user-owned keys not in the schema. */
export function checkFields(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new SettingsError('invalid', { root: true })
  }
  const output = {}
  const errors = {}
  for (const field of FIELDS) {
    try {
      output[field.key] = parseField(field, input[field.key] ?? field.default)
    } catch {
      errors[field.key] = 'invalid'
    }
  }
  if (Boolean(output.provider) !== Boolean(output.model) || Boolean(output.reasoningEffort) && !output.provider) {
    errors.provider = errors.model = 'route'
    if (output.reasoningEffort) errors.reasoningEffort = 'route'
  }
  if (Object.keys(errors).length) throw new SettingsError('invalid', errors)
  return output
}

/** Values for the editable page; inherited defaults fill omissions. */
export function draftFromConfig(raw = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new SettingsError('invalid', { root: true })
  const draft = {}
  for (const field of FIELDS) {
    const value = raw[field.key] ?? field.default
    draft[field.key] = field.type === 'sources' || field.type === 'multi' ? Array.isArray(value) ? value.join('\n') : String(value ?? '')
      : value === '' ? '' : String(value)
  }
  return draft
}

/**
 * The browser and Host derive the same writable projection from the actual
 * raw row configuration. Field omissions inherit defaults; no plugin code
 * relocates or rewrites the user's patch file.
 */
export function fromRawConfig(config, mode = 'normal') {
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    // An entry that is disabled may have no active fiber/read result.
    return { mode, revision: 0, inherited: {}, raw: {}, writable: false, editable: false, values: {} }
  }
  let values
  const inherited = {}
  const raw = { ...config }
  const isList = field => field.type === 'sources' || field.type === 'multi'
  for (const field of FIELDS) {
    if (!Object.hasOwn(raw, field.key)) {
      values ??= checkFields(raw)
      raw[field.key] = isList(field) ? [...values[field.key]] : values[field.key]
      inherited[field.key] = isList(field) ? [...field.default] : field.default
    } else if (isList(field)) raw[field.key] = Array.isArray(raw[field.key]) ? [...raw[field.key]] : raw[field.key]
  }
  try {
    // Validate all raw string shapes including trimming. Unknown raw keys are
    // kept when writing but intentionally not exposed as controls.
    values = checkFields(raw)
  } catch (error) {
    if (!(error instanceof SettingsError)) throw error
    values = { ...raw }
  }
  return { mode, inherited, raw, writable: true, editable: true, values }
}

/** JSON patch for the route, sent only on explicit save, with revision fence. */
export function editPayload(draft, base) {
  const fields = {}
  let dirty = false
  for (const field of FIELDS) {
    let value = draft[field.key]
    // Numeric input might not be dirty if only its formatting changed.
    if (field.type === 'float' || field.type === 'integer') {
      value = value.trim() === '' ? value : Number(value)
      if (typeof value === 'number' && Number.isFinite(value)) {
        const before = base.values[field.key]
        if (value === before && String(value) !== String(base.raw[field.key])) continue
      }
    }
    if ((field.type === 'sources' || field.type === 'multi') && typeof value === 'string') {
      value = value.split(/[\r\n,]+/).map(entry => entry.trim()).filter(Boolean)
      const before = Array.isArray(base.raw[field.key]) ? base.raw[field.key] : base.values[field.key]
      if (JSON.stringify(value) === JSON.stringify(before)) continue
    }
    if (field.type === 'text' && typeof value === 'string') {
      value = value.trim()
      if (field.optional && !value && !Object.hasOwn(base.raw, field.key)) continue
    }
    const rawValue = Object.hasOwn(base.raw, field.key) ? base.raw[field.key] : base.values[field.key]
    const sameAsInherited = (() => {
      if (!Object.hasOwn(base.inherited ?? {}, field.key)) return false
      if (field.type === 'sources' && typeof base.inherited[field.key] === 'string')
        return JSON.stringify(value) === JSON.stringify(base.inherited[field.key].split(/[\r\n,]+/).map(k => k.trim()).filter(Boolean))
      if (Array.isArray(value)) return Array.isArray(base.inherited[field.key]) && JSON.stringify(value) === JSON.stringify(base.inherited[field.key])
      return value === base.inherited[field.key] || typeof value === 'number' && String(value) === String(base.inherited[field.key])
    })()
    if (!sameAsInherited && value !== rawValue && (typeof value !== 'object' || !Object.is(value, rawValue))) {
      dirty = true
      fields[field.key] = value
    }
  }
  return { fields, dirty }
}

export function draftFromValues(values) {
  return draftFromConfig(typeof values.memoryDir === 'string' && values.memoryDir.startsWith('~')
    ? values : { ...values, memoryDir: FIELDS[0].default })
}
