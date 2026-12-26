import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { createRequire } from 'node:module'
const req = createRequire(import.meta.url)
const ts = req(process.env.DSH_TYPESCRIPT || '../../dsh-http-proxy/node_modules/.pnpm/typescript@5.6.2/node_modules/typescript')
const reactBase = '../../dsh-http-proxy/node_modules/.pnpm/react@19.3.1/node_modules/'
const React = req(reactBase + 'react')
const { renderToStaticMarkup } = req('../../dsh-http-proxy/node_modules/.pnpm/react-dom@19.3.1_react@19.3.1/node_modules/react-dom/server')
const browserDocument = {
  head: { append(style) { browserDocument.styles.push(style) } },
  styles: [], createElement() { return { dataset: {}, textContent: '', remove() { this.removed = true } } },
}
globalThis.window = {
  __ModuleLoader__: {
    load(entry) {
      globalThis.__memoryDelivery = {
        ...entry, require: id => {
          assert.equal(id, 'react', 'only the app React module is requested')
          return React
        },
      }
    },
  },
}
const fields = await import('../src/settings-fields.js')
const { FIELDS, GROUPS, SETTINGS_ROUTE, checkFields, draftFromConfig, draftFromValues, editPayload, fromRawConfig } = fields
// Compile the same TSX source in memory for model/rendering tests. The
// production bundle is tested separately below for its Harness registration.
const compiled = ts.transpileModule(readFileSync(new URL('../client/memory-settings.tsx', import.meta.url), 'utf8'), {
  fileName: 'memory-settings.tsx', compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
})
const testModule = { exports: {} }
new Function('require', 'module', 'exports', compiled.outputText)(id => {
  if (id === 'react') return React
  if (id === 'react/jsx-runtime') return req(reactBase + 'react/jsx-runtime')
  if (id === '../src/settings-fields.js') return fields
  throw new Error(`Unexpected test import: ${id}`)
}, testModule, testModule.exports)
const { createMemorySettingsModel, MemorySettingsPanel, fetchMemorySettings } = testModule.exports
const zh = JSON.parse(readFileSync(new URL('../locale/zh.json', import.meta.url), 'utf8')).settings
const en = JSON.parse(readFileSync(new URL('../locale/en.json', import.meta.url), 'utf8')).settings
const result = (raw, revision = 1, writable = true) => ({
  ok: true, status: 200, value: { ...fromRawConfig(raw), writable, revision },
})
function readonly(writable) {
  return { ok: true, status: 200, value: { writable, inherited: { ...draftFromConfig({}), maxTokens: 2048 }, values: {}, raw: {}, editable: false, revision: 2 } }
}
const settled = async fn => { await fn(); await new Promise(resolve => setImmediate(resolve)) }
const enT = (key, params = {}) => String(en[key] ?? key).replace(/\{(\w+)\}/g, (_, k) => String(params[k]))
const htmlText = html => html.replace(/<[^>]*>/g, '').replaceAll('&#x27;', "'").replaceAll('&amp;', '&').replaceAll('&quot;', '"')

test('built client artifact registers a real settings section and cleans up styles', async () => {
  await import('../client.js')
  const packed = globalThis.__memoryDelivery
  const client = packed.factory(packed.require)
  let dictionary, registration
  const disposed = []
  browserDocument.styles = []
  globalThis.document = browserDocument
  globalThis.__memoryDelivery.factory = () => client
  const ctx = {
    effect(fn) { const off = fn(); disposed.push(() => off?.()) },
    locale: {
      register(ns, dicts) { assert.equal(ns, 'settings.dshMemory'); assert.deepEqual(Object.keys(dicts.en), Object.keys(dicts.zh)); dictionary = dicts; return () => {} },
      bind(ns) { assert.equal(ns, 'settings.dshMemory'); return key => dictionary.zh[key] },
    },
    configForms: { get(id) { assert.equal(id, 'dsh-memory'); return { getSnapshot() { return { status: 'loading' } }, subscribe() { return () => {} } } } },
    slots: {
      inject(name, fn) { assert.equal(name, 'settings.section'); disposed.push(fn()) },
      register(options, component) { registration = { options, component }; return () => { this.unregistered = true } },
    },
  }
  assert.equal(client.apply(ctx), undefined)
  assert.equal(typeof client.apply, 'function')
  assert.deepEqual(client.inject, ['slots', 'locale'])
  assert.equal(registration.options.name, 'settings.section')
  assert.equal(registration.options.id, 'dsh-memory')
  assert.equal(registration.options.label(), '记忆')
  assert.equal(dictionary.en.nav, 'Memory')
  assert.equal(dictionary.zh.routeModeSession, '沿用会话模型')
  assert.equal(dictionary.en.routeModeSession, 'Use session model')
  assert.equal(registration.options.inject().api.read.length, 1, 'no host credentials cross the browser')
  assert.equal(typeof fetchMemorySettings().save, 'function')
  const styles = browserDocument.styles[0]
  assert.match(styles.textContent, /--dsw-alias-label-primary/)
  assert.match(styles.textContent, /--dsw-alias-button-primary-fill/)
  for (const dispose of disposed.reverse()) dispose()
  assert.equal(styles.removed, true)
  for (const dispose of disposed.reverse()) dispose()
  client.apply(ctx)
  assert.notEqual(styles, browserDocument.styles.at(-1))
})

test('every config field has a unique control, constraints, and a bilingual description', () => {
  const keys = FIELDS.map(field => field.key)
  assert.deepEqual(GROUPS.flatMap(group => group.fields), keys)
  assert.equal(new Set(keys).size, 16)
  assert.deepEqual(Object.keys(en).sort(), Object.keys(zh).sort())
  const source = readFileSync(new URL('../client/memory-settings.tsx', import.meta.url), 'utf8')
  for (const match of source.matchAll(/\bt\('([a-zA-Z]+)'/g)) assert.ok(match[1] in zh, `translation ${match[1]} missing`)
  for (const key of keys) for (const language of [zh, en]) assert.ok(language[key] && language[`${key}Hint`], `label/hint for ${key}`)
  for (const field of FIELDS.filter(field => field.options)) {
    for (const option of field.options) for (const language of [zh, en]) {
      assert.ok(language[`${field.key}Option_${option}`], `option label for ${field.key}=${option}`)
    }
  }
})

test('native field parsing rejects invalid types, ranges and incomplete routes and preserves valid explicit values', () => {
  assert.deepEqual(checkFields(draftFromConfig({})), Object.fromEntries(FIELDS.map(field => [field.key, field.default])))
  const configured = checkFields(draftFromConfig({
    provider: ' custom ', model: 'model-v', reasoningEffort: 'high', memoryDir: 'C:/memories',
    maxTokens: '128', temperature: '0', timeoutMs: '600000', maxInputChars: '500000', maxExistingChars: '2000000',
    maxAttempts: '5', maxQueue: '10000', userSourceKinds: 'user, goal\n user ,\n',
    recallMode: 'proactive', injectScope: 'workspace', injectCategories: 'preferences, knowledge\npreferences', injectMaxChars: '8000',
  }))
  assert.equal(configured.provider, 'custom'); assert.equal(configured.temperature, 0)
  assert.deepEqual(configured.userSourceKinds, ['user', 'goal'])
  assert.equal(configured.recallMode, 'proactive')
  assert.equal(configured.injectScope, 'workspace')
  assert.deepEqual(configured.injectCategories, ['preferences', 'knowledge'])
  assert.equal(configured.injectMaxChars, 8000)
  assert.equal(checkFields({ ...draftFromConfig({}), provider: ' ', model: ' ', reasoningEffort: ' ' }).provider, '')
  for (const [key, value] of [
    ['memoryDir', ''], ['memoryDir', 'C:/'], ['memoryDir', 'C:\\'], ['provider', 'x'], ['reasoningEffort', 'high'],
    ['maxTokens', '127'], ['maxTokens', '2048.5'], ['maxTokens', 'NaN'], ['temperature', '-0.1'], ['temperature', '2.01'],
    ['timeoutMs', '999'], ['maxInputChars', '999'], ['maxExistingChars', '99999999'], ['maxAttempts', '0'],
    ['maxAttempts', '6'], ['maxQueue', '0'], ['userSourceKinds', ''], ['userSourceKinds', '\n,,\n'],
    ['recallMode', 'auto'], ['injectScope', 'all'], ['injectCategories', ''], ['injectCategories', 'preferences\nunknown'],
    ['injectMaxChars', '499'], ['injectMaxChars', '100001'], ['injectMaxChars', '6000.5'],
  ]) assert.throws(() => checkFields({ ...draftFromConfig({}), [key]: value }), error => error.code === 'invalid' && Boolean(error.fields[key]), `${key}=${value}`)
})

test('dirty tracking treats default source kinds as inherited and saves only explicit changes', () => {
  const base = fromRawConfig({ maxTokens: 4096, unknownFutureKey: { keep: true } })
  const draft = draftFromConfig(base.values)
  assert.equal(editPayload(draft, base).dirty, false)
  const withSpacing = { ...draft, userSourceKinds: 'user, goal,\n' }
  assert.equal(editPayload(withSpacing, base).dirty, false)
  const changed = editPayload({ ...draft, maxTokens: '8192', provider: 'custom', model: 'fast', userSourceKinds: 'user,\ngoal' }, base)
  assert.deepEqual(changed, { dirty: true, fields: { provider: 'custom', model: 'fast', maxTokens: 8192 } })
  assert.deepEqual(editPayload({ ...draft, recallMode: 'proactive', injectScope: 'workspace', injectCategories: 'knowledge\npreferences', injectMaxChars: '8000' }, base), {
    dirty: true,
    fields: { recallMode: 'proactive', injectScope: 'workspace', injectCategories: ['knowledge', 'preferences'], injectMaxChars: 8000 },
  })
})

test('restore-defaults draft writes back the non-default directory and budget without pinning inherited defaults', () => {
  const base = { ...fromRawConfig({ memoryDir: 'D:/custom-memory', maxTokens: 4096 }), writable: true, revision: 'r1' }
  const defaults = draftFromValues(Object.fromEntries(FIELDS.map(field => [field.key, field.default])))
  assert.deepEqual(editPayload(defaults, base), { dirty: true, fields: { memoryDir: '~/.dsh/memory', maxTokens: 2048 } })
})

test('stale save keeps the draft as dirty and reloads the accepted Host values', async () => {
  let revision = 4
  let current = { ...draftFromConfig({}), maxTokens: 2048 }
  const api = {
    async read() { return result(current, revision) },
    async save() { revision++; current = { ...current, maxTokens: 4096 }; return { ok: false, status: 409 } },
  }
  const model = createMemorySettingsModel(api)
  const stop = model.start()
  try {
    await settled(async () => {})
    assert.equal(model.getSnapshot().phase, 'ready')
    model.update('maxTokens', '8192')
    assert.equal(await model.persist(api.save), 'conflict')
    assert.equal(model.getSnapshot().draft.maxTokens, '8192', 'draft survives conflict')
    assert.equal(model.getSnapshot().base.values.maxTokens, 4096, 'latest accepted value replaces base')
    assert.equal(model.getSnapshot().revision, 5)
    assert.equal(model.isDirty(), true)
    const actual = model.getSnapshot().base.values
    assert.deepEqual(Object.keys(actual), FIELDS.map(field => field.key))
    model.setDraft(model.getSnapshot().draft)
    assert.equal(model.isDirty(), false)
  } finally { stop() }
})

test('unavailable, readonly and connection errors have distinct states and no write is attempted', async () => {
  let status = 404; let reject = false; let reads = 0
  const api = {
    async read() { reads++; if (reject) throw new Error('offline'); return status === 404 ? { ok: false, status } : readonly(status !== 503) },
    async save() { throw new Error('not called') },
  }
  const model = createMemorySettingsModel(api)
  const stop = model.start()
  try {
    await settled(async () => {}); assert.equal(model.getSnapshot().phase, 'unavailable')
    status = 503; reject = true
    model.stop(); model.start(); await settled(async () => {}); assert.equal(model.getSnapshot().phase, 'error')
    reject = false; status = 503
    model.stop(); model.start(); await settled(async () => {}); assert.equal(model.getSnapshot().phase, 'readonly', JSON.stringify(model.getSnapshot()))
    assert.equal(await model.persist(api.save), 'readonly')
    assert.equal(reads, 3)
  } finally { stop() }
})

test('invalid drafts avoid transport; successful save adopts the canonical Host values', async () => {
  let calls = 0
  let config = { ...draftFromConfig({}) }
  const api = {
    async read() { return result(config, 0) },
    async save(revision, fields) { calls++; assert.equal(revision, 0); config = checkFields({ ...config, ...fields }); return result(config, 1) },
  }
  const model = createMemorySettingsModel(api)
  const stop = model.start()
  try {
    await settled(async () => {})
    model.update('temperature', '3'); assert.equal(await model.persist(api.save), 'invalid'); assert.equal(calls, 0)
    model.update('temperature', '0.3'); model.update('model', 'fast')
    assert.equal(await model.persist(api.save), 'invalid'); assert.equal(calls, 0, 'partial route rejected')
    model.update('provider', 'custom')
    assert.equal(await model.persist(api.save), 'saved'); assert.equal(calls, 1); assert.equal(model.isDirty(), false)
    const saved = model.getSnapshot(); assert.equal(saved.revision, 1); assert.equal(saved.draft.temperature, '0.3')
  } finally { stop() }
})

test('real React SSR contains all groups, labels, hints, default ranges and inherited route controls', async () => {
  const values = { ...draftFromConfig({}), memoryDir: '~/.dsh/memory' }
  const api = { async read() { return result(values) }, async save() { throw new Error('unused') } }
  const model = createMemorySettingsModel(api)
  const stop = model.start()
  try {
    await settled(async () => {})
    const markup = renderToStaticMarkup(React.createElement(MemorySettingsPanel, { model, api, t: enT }))
    const html = htmlText(markup)
    const routeOnlyHints = new Set(['provider', 'providerHint', 'model', 'modelHint', 'reasoningEffort', 'reasoningEffortHint', 'reasoningEffortPlaceholder', 'userSourceKindsPlaceholder'])
    for (const optionalTemplate of ['defaultIs', 'inherited']) routeOnlyHints.add(optionalTemplate)
    const stateOnly = new Set(['loading', 'unavailable', 'readonly', 'restartNotice', 'disabled', 'undoReset', 'modified', 'saved', 'saving', 'nav'])
    const errorOnly = /^error|^invalid|^range|^required|^integer|^directory|^routeError|^sourcesError|^categoriesError|^optionError/
    for (const [key, phrase] of Object.entries(en)) {
      if (!routeOnlyHints.has(key) && !stateOnly.has(key) && !errorOnly.test(key)) assert.ok(html.includes(phrase), `rendered ${key}`)
    }
    assert.ok(markup.includes('<h2>Memory</h2>'))
    assert.equal((markup.match(/<input /g) ?? []).length, 14, 'route fields hidden in session mode; 5 category checkboxes visible')
    assert.equal((markup.match(/<input type="checkbox"/g) ?? []).length, 5, 'one checkbox per long-term category')
    assert.equal((markup.match(/<textarea /g) ?? []).length, 1, 'source kinds input')
    assert.equal((markup.match(/<select /g) ?? []).length, 2, 'recall mode and injection scope selects')
    assert.ok(markup.includes('type="number"') && markup.includes('min="0"') && markup.includes('max="2"') && markup.includes('step="any"'))
    for (const key of GROUPS.flatMap(group => group.fields)) {
      if (routeOnlyHints.has(key)) assert.ok(!markup.includes(`name="${key}"`), `route control hidden: ${key}`)
      else assert.ok(markup.includes(`name="${key}"`), `one control for ${key}`)
    }
    assert.equal((markup.match(/<section /g) ?? []).length, 6, 'six config groups')
    assert.ok(!markup.includes('undefined–undefined'), 'non-numeric fields do not show an undefined range')
    assert.ok(markup.includes('aria-pressed="true">Use session model'), 'default route mode')
    assert.ok(!markup.includes('name="provider"'), 'session provider not shown')
    for (const value of ['128–32768', '0–2', '1000–500000', '1000–2000000', '1000–600000', '1–5', '1–10000', '500–100000']) assert.ok(html.includes(value), `range ${value}`)
    assert.ok(markup.includes('<option value="inject"'), 'default recall mode rendered')
    assert.match(markup, /<input[^>]*value="preferences"[^>]*checked=""|<input[^>]*checked=""[^>]*value="preferences"/, 'default categories checked')
  } finally { stop() }
})
