import assert from 'node:assert/strict'
import test from 'node:test'
import { configRevision, registerSettingsRoute } from '../src/settings-route.js'
import { SETTINGS_NS, SETTINGS_ROUTE } from '../src/settings-fields.js'

const revisionOf = value => ({ ...value, revision: configRevision(value) })
function setup({ raw = { memoryDir: 'C:/memory', maxTokens: 2048, futureKeep: { a: 1 } }, fail } = {}) {
  const saved = structuredClone(raw)
  let disposer, route, edits = 0
  const entry = { options: { config: saved } }
  const ctx = {
    get(name) {
      if (name === 'connection') return { fetch: { register(value) { route = value; return () => { disposer = true } } } }
      if (name === 'configEditor') return {
        async edit(entry, change) {
          const next = await change(structuredClone(saved), {})
          if (fail) throw new Error(fail)
          Object.assign(saved, next)
          entry.options.config = saved
          edits++
        },
      }
      return undefined
    },
    effect(setup) { return setup() },
    fiber: { uid: 1, entry },
  }
  const warnings = []
  registerSettingsRoute(ctx, raw, { warn(message) { warnings.push(message) } })
  const call = body => route.fetch(new Request('http://localhost' + SETTINGS_ROUTE, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  })).then(async response => ({ status: response.status, body: await response.json() }))
  return { call, saved, get edits() { return edits }, warnings, get disposed() { return disposer }, route }
}

test('settings route registers only its private authenticated POST endpoint and returns the client envelope', async () => {
  const { route, call, disposed } = setup()
  assert.equal(route.path, '/api/dsh-memory/settings')
  assert.deepEqual(route.methods, ['POST'])
  assert.equal(route.requestBody, 'buffered')
  const read = await call({ ns: SETTINGS_NS, action: 'read' })
  assert.equal(read.status, 200)
  assert.equal(read.body.ok, true)
  assert.equal(read.body.value.values.maxTokens, 2048)
  assert.equal(read.body.value.raw.futureKeep.a, 1)
  assert.equal(typeof read.body.value.revision, 'string')
  assert.equal((await call({ ns: 'other', action: 'read' })).status, 400)
  assert.equal((await call({ ns: SETTINGS_NS, action: 'unknown' })).status, 400)
  const badType = await route.fetch(new Request('http://localhost' + SETTINGS_ROUTE, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: 'x' }))
  assert.equal(badType.status, 400)
  assert.equal(disposed, undefined)
})

test('settings save writes only submitted schema fields, preserves unknown keys and rejects stale revisions', async () => {
  const state = setup()
  const before = (await state.call({ ns: SETTINGS_NS, action: 'read' })).body.value
  const saved = await state.call({ ns: SETTINGS_NS, action: 'save', revision: before.revision, fields: { maxTokens: 4096, futureKeep: { hacked: true }, unknown: 1 } })
  assert.equal(saved.status, 200)
  assert.equal(saved.body.value.values.maxTokens, 4096)
  assert.deepEqual(state.saved.futureKeep, { a: 1 }, 'unknown existing config survives')
  assert.equal(state.saved.unknown, undefined)
  assert.notEqual(saved.body.value.revision, before.revision)
  assert.equal((await state.call({ ns: SETTINGS_NS, action: 'save', revision: before.revision, fields: { maxTokens: 8192 } })).status, 409)
  assert.equal(state.saved.maxTokens, 4096)
  assert.equal(state.edits, 1, 'stale save must not run an edit')
})

test('failed activation or invalid revision leaves the raw configuration and reported revision unchanged', async () => {
  const original = { memoryDir: 'C:/memory', maxTokens: 2048 }
  const state = setup({ raw: original, fail: 'invalid config' })
  const revision = configRevision(original)
  const failed = await state.call({ ns: SETTINGS_NS, action: 'save', revision, fields: { maxTokens: 5 } })
  assert.equal(failed.status, 422)
  assert.match(state.warnings.at(-1), /invalid config/)
  assert.deepEqual(state.saved, original)
  assert.equal((await state.call({ ns: SETTINGS_NS, action: 'save', revision: 1, fields: { maxTokens: 5 } })).status, 400)
})
