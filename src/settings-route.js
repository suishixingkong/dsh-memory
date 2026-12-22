/**
 * Revision-fenced configuration save over Connection's authenticated /api
 * carrier. The route never writes profile files itself: ConfigEditor validates
 * and atomically commits through the Loader, rolling back failed activation.
 */
import { createHash } from 'node:crypto'
import { FIELDS, SETTINGS_NS, SETTINGS_ROUTE, fromRawConfig } from './settings-fields.js'

const known = new Set(FIELDS.map(field => field.key))
const reply = (status, body) => Response.json(body, { status, headers: { 'cache-control': 'no-store' } })

function canonical(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'undefined'
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`
}

/** Optimistic-concurrency token for the raw row configuration. */
export function configRevision(config) {
  return createHash('sha256').update(canonical(config)).digest('hex').slice(0, 24)
}

export function registerSettingsRoute(ctx, entryConfig, logger) {
  const connection = ctx.get?.('connection') ?? ctx.connection
  const register = connection?.fetch?.register
  if (typeof register !== 'function') return
  const editor = () => ctx.get?.('configEditor')
  ctx.effect(() => register.call(connection.fetch, {
    path: SETTINGS_ROUTE,
    methods: ['POST'],
    requestBody: 'buffered',
    async fetch(request) {
      if (!request.headers.get('content-type')?.toLowerCase().startsWith('application/json')) {
        return reply(400, { error: 'invalid' })
      }
      let input
      try {
        const raw = await request.text()
        if (new TextEncoder().encode(raw).byteLength > 16 * 1024) return reply(413, { error: 'invalid' })
        input = JSON.parse(raw)
      } catch { return reply(400, { error: 'invalid' }) }
      if (!input || typeof input !== 'object' || Array.isArray(input) || input.ns !== SETTINGS_NS
          || !['read', 'save'].includes(input.action)) return reply(400, { error: 'invalid' })
      const entry = ctx.fiber?.entry
      if (!entry?.options || ctx.fiber?.uid == null) return reply(503, { error: 'unavailable' })
      const current = entry.options.config ?? entryConfig ?? {}
      if (input.action === 'read') {
        return reply(200, { ok: true, value: { ...fromRawConfig(current), revision: configRevision(current) } })
      }
      const fields = input.fields && typeof input.fields === 'object' && !Array.isArray(input.fields)
        ? Object.fromEntries(Object.entries(input.fields).filter(([key]) => known.has(key))) : undefined
      if (typeof input.revision !== 'string' || input.revision.length === 0 || !fields || !Object.keys(fields).length) {
        return reply(400, { error: 'invalid' })
      }
      const service = editor()
      if (!service?.edit) return reply(503, { error: 'unavailable' })
      let saved
      try {
        await service.edit(entry, (raw) => {
          // This callback runs within ConfigEditor's serialized edit lock.
          if (configRevision(raw) !== input.revision) {
            const conflict = new Error('settings conflict')
            conflict.code = 'SETTINGS_CONFLICT'
            throw conflict
          }
          const next = { ...raw, ...structuredClone(fields) }
          saved = next
          return next
        })
        const snapshot = { ...fromRawConfig(saved), revision: configRevision(saved) }
        return reply(200, { ok: true, value: snapshot })
      } catch (error) {
        if (error?.code === 'SETTINGS_CONFLICT') return reply(409, { error: 'conflict' })
        logger.warn?.(`[dsh-memory] 设置未应用：${error?.message ?? String(error)}`)
        return reply(422, { error: 'rejected' })
      }
    },
  }), 'dsh-memory: settings route')
}
