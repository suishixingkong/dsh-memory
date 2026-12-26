import assert from 'node:assert/strict'
import path from 'node:path'
import test from 'node:test'
import { DEFAULT_CONFIG, resolveConfig } from '../src/config.js'

test('config materializes defaults and expands ~ from the supplied home', () => {
  const config = resolveConfig({}, { homedir: path.join(path.parse(process.cwd()).root, 'home', 'tester') })
  assert.equal(config.memoryDir, path.join(path.parse(process.cwd()).root, 'home', 'tester', '.dsh', 'memory'))
  assert.equal(config.provider, '')
  assert.equal(config.model, '')
  assert.equal(config.maxTokens, DEFAULT_CONFIG.maxTokens)
  assert.equal(config.timeoutMs, 60_000)
  assert.deepEqual([...config.userSourceKinds], ['user', 'goal'])
  assert.equal(config.recallMode, 'inject')
  assert.equal(config.injectScope, 'both')
  assert.deepEqual([...config.injectCategories], ['preferences', 'profile', 'knowledge', 'projects', 'other'])
  assert.equal(config.injectMaxChars, 6000)
  assert.ok(Object.isFrozen(config))
})

test('explicit route requires both provider and model', () => {
  assert.throws(() => resolveConfig({ provider: 'deepseek' }), /provider and model/)
  assert.throws(() => resolveConfig({ model: 'deepseek-chat' }), /provider and model/)
  assert.throws(() => resolveConfig({ reasoningEffort: 'low' }), /requires an explicit provider and model/)
  const config = resolveConfig({ provider: ' deepseek ', model: ' deepseek-chat ', reasoningEffort: 'low' })
  assert.deepEqual([config.provider, config.model, config.reasoningEffort], ['deepseek', 'deepseek-chat', 'low'])
})

test('invalid config is rejected at activation', () => {
  assert.throws(() => resolveConfig({ unknown: true }), /unknown config key/)
  assert.throws(() => resolveConfig({ maxTokens: 0 }), /maxTokens/)
  assert.throws(() => resolveConfig({ temperature: 3 }), /temperature/)
  assert.throws(() => resolveConfig({ timeoutMs: 10 }), /timeoutMs/)
  assert.throws(() => resolveConfig({ maxAttempts: 9 }), /maxAttempts/)
  assert.throws(() => resolveConfig({ memoryDir: '' }), /memoryDir/)
  assert.throws(() => resolveConfig({ userSourceKinds: [] }), /userSourceKinds/)
  assert.throws(() => resolveConfig({ userSourceKinds: ['user', ' '] }), /userSourceKinds/)
  assert.throws(() => resolveConfig({ recallMode: 'always' }), /recallMode/)
  assert.throws(() => resolveConfig({ injectScope: 'all' }), /injectScope/)
  assert.throws(() => resolveConfig({ injectCategories: [] }), /injectCategories/)
  assert.throws(() => resolveConfig({ injectCategories: ['preferences', 'unknown'] }), /injectCategories/)
  assert.throws(() => resolveConfig({ injectCategories: 'preferences' }), /injectCategories/)
  assert.throws(() => resolveConfig({ injectMaxChars: 499 }), /injectMaxChars/)
  assert.throws(() => resolveConfig({ injectMaxChars: 100_001 }), /injectMaxChars/)
  assert.throws(() => resolveConfig({ injectMaxChars: 6000.5 }), /injectMaxChars/)
})

test('user source kinds are deduplicated and memoryDir accepts an absolute path', () => {
  const memoryDir = path.resolve('custom-memory')
  const config = resolveConfig({ memoryDir, temperature: 0, userSourceKinds: ['user', 'goal', 'user'] })
  assert.equal(config.memoryDir, memoryDir)
  assert.equal(config.temperature, 0)
  assert.deepEqual([...config.userSourceKinds], ['user', 'goal'])
})

test('recall settings accept valid explicit values and deduplicate categories', () => {
  const config = resolveConfig({
    recallMode: 'hybrid',
    injectScope: 'workspace',
    injectCategories: ['knowledge', 'preferences', 'knowledge'],
    injectMaxChars: 12_000,
  })
  assert.equal(config.recallMode, 'hybrid')
  assert.equal(config.injectScope, 'workspace')
  assert.deepEqual([...config.injectCategories], ['knowledge', 'preferences'])
  assert.ok(Object.isFrozen(config.injectCategories))
  assert.equal(config.injectMaxChars, 12_000)
})
