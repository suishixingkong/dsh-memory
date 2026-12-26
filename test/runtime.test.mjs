import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { apply, createMemoryRuntime, inject, name } from '../index.js'

function fakeContext({ cwd, llm }) {
  const handlers = new Map()
  const sections = []
  const tools = []
  let disposer
  const ctx = {
    llm,
    systemPrompt: {
      section(section) { sections.push(section); return () => {} },
    },
    tools: {
      register(tool) { tools.push(tool); return () => {} },
    },
    on(event, listener) { handlers.set(event, listener); return () => {} },
    effect(setup) { disposer = setup(); return () => disposer?.() },
    get(service) {
      if (service === 'workingDirectory') return { get: () => cwd }
      if (service === 'agents') return { get: () => undefined }
      return undefined
    },
    emit(event, ...args) { handlers.get(event)?.(...args) },
    meta: { sections, tools, handlers, dispose: () => disposer?.() },
  }
  return ctx
}

function llmReturning(answer, calls = []) {
  return {
    async *stream(options) {
      calls.push(options)
      yield { type: 'text-delta', index: 0, text: answer }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
}

function completedTurn(turn, userText, assistantText) {
  return [
    { type: 'turn/start', data: { turn } },
    { type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: '<system-reminder>time</system-reminder>' }], source: { kind: 'time-context' } } },
    { type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: userText }], source: { kind: 'user' } } },
    { type: 'assistant/message', data: { turn, step: 1, message: { role: 'assistant', content: [{ type: 'reasoning', text: 'hidden' }, { type: 'text', text: assistantText }] } } },
    { type: 'turn/end', data: { turn, reason: { kind: 'completed' } } },
  ]
}

test('plugin exports expected inject dependencies and apply is synchronous void', () => {
  assert.deepEqual(inject, ['tools', 'systemPrompt', 'llm'])
  assert.equal(name, 'dsh-memory')
  assert.equal(apply.length, 1)
})

test('runtime wires real turn/end events to extraction, files, tools and static prompt', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-memory-runtime-'))
  const cwd = path.join(root, 'workspace')
  const memoryDir = path.join(root, 'home', '.dsh', 'memory')
  const { mkdir, readFile } = await import('node:fs/promises')
  await mkdir(cwd)
  try {
    const calls = []
    const answers = [
      JSON.stringify({
        longTerm: [{ category: 'preferences', title: '默认中文', summary: '沟通语言', content: '运行时保存的长期事实：用户偏好简体中文。' }],
        workspace: [{ title: '测试命令', summary: 'npm test', content: '运行时保存的工作区事实：使用 npm test。' }],
      }),
      JSON.stringify({
        longTerm: [{ category: 'preferences', title: '重复', summary: '重复', content: '运行时保存的长期事实：用户偏好简体中文。' }],
        workspace: [],
      }),
      JSON.stringify({ longTerm: [], workspace: [] }),
    ]
    const llm = {
      async *stream(options) {
        calls.push(options)
        const answer = answers[Math.min(calls.length - 1, answers.length - 1)]
        yield { type: 'text-delta', index: 0, text: answer }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    }
    const ctx = fakeContext({ cwd, llm })
    const warnings = []
    const runtime = createMemoryRuntime(ctx, { memoryDir, maxAttempts: 1 }, { logger: { info() {}, warn: message => warnings.push(message) } })
    assert.deepEqual(ctx.meta.tools.map(tool => tool.name).sort(), ['memory_read_index', 'memory_read_section', 'memory_read_toc'])
    assert.equal(ctx.meta.sections.length, 2)
    assert.deepEqual(ctx.meta.sections.map(section => section.name), ['memory:paths', 'memory:injected'])
    assert.equal(typeof ctx.meta.sections[1].text, 'function')
    const session = {
      id: 'session-real-shape',
      header: { cwd },
      requestHeader: () => ({ config: { provider: 'logged-provider', model: 'logged-model' } }),
    }
    const emit = event => ctx.emit('session/event', session, event)

    // Mid-turn events before turn/end do not call the LLM.
    for (const event of completedTurn(1, '记住：我偏好简体中文，这个项目用 npm test。', '已了解。').slice(0, -1)) emit(event)
    assert.equal(calls.length, 0)
    emit({ type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
    await runtime.pipeline.idle()
    assert.equal(calls.length, 1)
    assert.equal(calls[0].provider, 'logged-provider')
    assert.equal(calls[0].model, 'logged-model')
    const sent = calls[0].messages[0].content[0].text
    assert.ok(sent.includes('记住：我偏好简体中文'))
    assert.ok(sent.includes('已了解。'))
    assert.ok(!sent.includes('hidden'))
    assert.ok(!sent.includes('<system-reminder>'))
    assert.ok((await readFile(path.join(memoryDir, 'preferences.md'), 'utf8')).includes('运行时保存的长期事实'))
    assert.ok((await readFile(path.join(cwd, 'memory.md'), 'utf8')).includes('运行时保存的工作区事实'))

    // Default inject mode: the static guidance never contains bodies, while the
    // separate dynamic section loads only current header indexes (titles and
    // summaries) for the next assembly. Bodies require memory_read_section.
    assert.equal(ctx.meta.sections[0].text, ctx.meta.sections[0].text.trim())
    assert.ok(!ctx.meta.sections[0].text.includes('运行时保存的长期事实'))
    assert.ok(!ctx.meta.sections[0].text.includes('运行时保存的工作区事实'))
    const injected = ctx.meta.sections[1].text({ session })
    assert.ok(injected.includes('- S01 · 默认中文 — 沟通语言'))
    assert.ok(injected.includes('- W01 · 测试命令 — npm test'))
    assert.ok(!injected.includes('运行时保存的长期事实'))
    assert.ok(!injected.includes('运行时保存的工作区事实'))
    assert.ok(injected.includes('call `memory_read_section` to read the corresponding body'))

    // Second turn: existing memory is passed only to the extractor for dedupe.
    for (const event of completedTurn(2, '继续使用中文。', '好的。')) emit(event)
    await runtime.pipeline.idle()
    assert.equal(calls.length, 2)
    assert.ok(calls[1].messages[0].content[0].text.includes('运行时保存的长期事实'), 'existing detail goes to the auxiliary extractor')
    const preferences = await readFile(path.join(memoryDir, 'preferences.md'), 'utf8')
    assert.equal((preferences.match(/运行时保存的长期事实/g) ?? []).length, 1)
    assert.ok(!ctx.meta.sections[0].text.includes('运行时保存的长期事实'))
    const injectedAgain = ctx.meta.sections[1].text({ session })
    assert.ok(injectedAgain.includes('- S01 · 默认中文 — 沟通语言'))
    assert.ok(injectedAgain.includes('- W01 · 测试命令 — npm test'))
    assert.ok(!injectedAgain.includes('运行时保存的长期事实'))
    assert.ok(!injectedAgain.includes('运行时保存的工作区事实'))

    // Third turn with no important new information leaves the files untouched.
    const before = await readFile(path.join(memoryDir, 'memory.md'), 'utf8')
    for (const event of completedTurn(3, '谢谢', '不客气')) emit(event)
    await runtime.pipeline.idle()
    assert.equal(calls.length, 3)
    assert.equal(await readFile(path.join(memoryDir, 'memory.md'), 'utf8'), before)

    // Stopping the plugin disposes its pipeline without throwing.
    ctx.meta.dispose()
    assert.equal(warnings.length, 0)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('runtime skips extraction with a warning when no model route can be resolved', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-memory-noroute-'))
  const cwd = path.join(root, 'workspace')
  const { mkdir, stat } = await import('node:fs/promises')
  await mkdir(cwd)
  try {
    const calls = []
    const ctx = fakeContext({ cwd, llm: llmReturning('{}', calls) })
    const warnings = []
    const runtime = createMemoryRuntime(ctx, { memoryDir: path.join(root, 'memory'), maxAttempts: 1 }, { logger: { info() {}, warn: message => warnings.push(message) } })
    const session = { id: 'session-no-route', header: { cwd }, requestHeader: () => undefined, snapshotEvents: () => [] }
    for (const event of completedTurn(1, '我偏好中文。', '知道了。')) ctx.emit('session/event', session, event)
    await runtime.pipeline.idle()
    assert.equal(calls.length, 0)
    assert.equal(warnings.length, 1)
    assert.match(warnings[0], /无法确定模型路由/)
    await assert.rejects(stat(path.join(root, 'memory')), error => error.code === 'ENOENT')
    ctx.meta.dispose()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
