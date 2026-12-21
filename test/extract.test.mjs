import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { resolveConfig } from '../src/config.js'
import {
  MemoryPipeline,
  TurnCollector,
  buildExtractionPayload,
  collectModelText,
  fitExistingMemory,
  fitMessages,
  parseExtractionResponse,
  resolveRoute,
  visibleText,
} from '../src/extract.js'
import { parseLongTermFile, parseWorkspaceMemory } from '../src/markdown.js'
import { MemoryStore } from '../src/store.js'

function memoryAnswer(longTerm = [], workspace = []) {
  return JSON.stringify({ longTerm, workspace })
}

function makeJob(cwd, messages, turn = 1) {
  return {
    sessionId: 'session-test',
    turn,
    reason: 'completed',
    cwd,
    route: { provider: 'fake-provider', model: 'fake-model' },
    messages,
  }
}

function scriptedLlm(handlers) {
  const calls = []
  return {
    calls,
    async *stream(options) {
      const index = calls.length
      calls.push(options)
      const handler = handlers[Math.min(index, handlers.length - 1)]
      const result = await handler(options, index)
      if (result && typeof result === 'object' && result.finish) {
        for (const chunk of result.chunks ?? []) yield chunk
        yield { type: 'finish', reason: result.finish }
        return
      }
      if (typeof result === 'string') {
        yield { type: 'text-delta', index: 0, text: result.slice(0, Math.ceil(result.length / 2)) }
        yield { type: 'text-delta', index: 0, text: result.slice(Math.ceil(result.length / 2)) }
        yield { type: 'finish', reason: { kind: 'stop' } }
        return
      }
      throw new Error('unexpected fake response')
    },
  }
}

async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-memory-extract-'))
  const cwd = path.join(root, 'workspace')
  const memoryDir = path.join(root, 'home', '.dsh', 'memory')
  const store = new MemoryStore({ memoryDir })
  const { mkdir } = await import('node:fs/promises')
  await mkdir(cwd)
  return { root, cwd, memoryDir, store }
}

const quietLogger = { info() {}, warn() {} }

test('TurnCollector keeps human and goal prompts plus visible assistant text only', () => {
  const collector = new TurnCollector({ userSourceKinds: ['user', 'goal'] })
  const session = { id: 'session-a' }
  const send = (type, data) => collector.onEvent(session, { type, data })
  assert.equal(send('turn/start', { turn: 1 }), undefined)
  assert.equal(send('user/message', {
    content: [{ type: 'text', text: 'The user changed the approval policy.' }],
    source: { kind: 'user-approval' },
  }), undefined)
  assert.equal(send('user/message', {
    content: [{ type: 'text', text: '<system-reminder>temporary runtime context</system-reminder>' }],
    source: { kind: 'runtime-context' },
  }), undefined)
  assert.equal(send('user/message', {
    content: [
      { type: 'text', text: '请记住：我默认使用简体中文。\n<system-reminder>ignore this</system-reminder>' },
      { type: 'image', attachment: {} },
    ],
    source: { kind: 'user' },
  }), undefined)
  assert.equal(send('assistant/message', {
    turn: 1, step: 1,
    message: { content: [{ type: 'reasoning', text: 'private reasoning' }, { type: 'tool-call', name: 'x', arguments: '{}' }] },
  }), undefined)
  assert.equal(send('assistant/message', {
    turn: 1, step: 2,
    message: { content: [{ type: 'text', text: '好的，我会使用简体中文。' }, { type: 'reasoning', text: 'hidden' }] },
  }), undefined)
  assert.equal(send('assistant/message', { turn: 99, step: 1, message: { content: [{ type: 'text', text: 'wrong turn' }] } }), undefined)
  const job = send('turn/end', { turn: 1, reason: { kind: 'completed' } })
  assert.deepEqual(job, {
    sessionId: 'session-a',
    turn: 1,
    reason: 'completed',
    messages: [
      { role: 'user', text: '请记住：我默认使用简体中文。' },
      { role: 'assistant', text: '好的，我会使用简体中文。' },
    ],
  })
  assert.equal(send('turn/end', { turn: 1, reason: { kind: 'completed' } }), undefined, 'a turn is finalized only once')

  send('turn/start', { turn: 2 })
  send('user/message', {
    content: [{ type: 'text', text: '<goal_round>\n目标：开发插件\n<system-reminder>do not keep</system-reminder>\n</goal_round>' }],
    source: { kind: 'goal' },
  })
  send('assistant/message', { turn: 2, step: 1, message: { content: [{ type: 'reasoning', text: 'only thought' }] } })
  const goalJob = send('turn/end', { turn: 2, reason: { kind: 'max-tokens' } })
  assert.equal(goalJob.reason, 'max-tokens')
  assert.deepEqual(goalJob.messages, [{ role: 'user', text: '<goal_round>\n目标：开发插件\n</goal_round>' }])

  send('turn/start', { turn: 3 })
  send('user/message', { content: [{ type: 'text', text: 'hi' }], source: { kind: 'time-context' } })
  assert.equal(send('turn/end', { turn: 3, reason: { kind: 'completed' } }), undefined, 'synthetic-only turns are skipped')
  collector.clear()
})

test('visibleText ignores non-text blocks and never leaks private reasoning', () => {
  assert.equal(visibleText([
    { type: 'reasoning', text: 'secret thought' },
    { type: 'text', text: ' visible ' },
    { type: 'text', text: 'second' },
  ]), 'visible \nsecond')
  assert.equal(visibleText(undefined), '')
})

test('resolveRoute prefers explicit config, then live agent choice, then logged header', () => {
  const explicit = resolveConfig({ provider: 'p', model: 'm', reasoningEffort: 'low' })
  assert.deepEqual(resolveRoute(explicit, {}, { model: { current: () => ({ provider: 'agent', model: 'a' }) } }), {
    provider: 'p', model: 'm', reasoningEffort: 'low',
  })
  const inherited = resolveConfig({})
  assert.deepEqual(resolveRoute(inherited, {}, { model: { current: () => ({ provider: 'agent', model: 'a' }) } }), {
    provider: 'agent', model: 'a',
  })
  assert.deepEqual(resolveRoute(inherited, { requestHeader: () => ({ config: { provider: 'logged', model: 'l' } }) }), {
    provider: 'logged', model: 'l',
  })
  assert.deepEqual(resolveRoute(inherited, {
    requestHeader: () => undefined,
    snapshotEvents: () => [
      { type: 'request/header', data: { header: { config: { provider: 'old', model: 'o' } } } },
      { type: 'request/header', data: { header: { config: { provider: 'new', model: 'n' } } } },
    ],
  }), { provider: 'new', model: 'n' })
  assert.equal(resolveRoute(inherited, {}), undefined)
})

test('parseExtractionResponse accepts fenced JSON and normalizes category, title, summary and content', () => {
  const answer = [
    '说明文字，不应进入记忆。',
    '```json',
    JSON.stringify({
      longTerm: [
        { category: '用户偏好与协作', title: '默认中文', summary: '沟通语言', content: '用户默认使用简体中文。' },
        { category: 'preferences.md', title: '', summary: '', content: '第一行自动作标题。\n第二行内容。' },
        { category: 'unknown-type', title: '其它事实', content: '归入 other。' },
        { category: 'preferences', title: '无效', summary: '没有正文', content: '   ' },
        { category: 'preferences', title: '缺少摘要', content: '这段内容会派生出索引摘要。' },
      ],
      workspace: [
        { title: '测试命令', summary: '使用 npm test', content: '提交前运行 npm test。' },
        'not-an-object',
      ],
    }),
    '```',
    '尾注',
  ].join('\n')
  const parsed = parseExtractionResponse(answer)
  assert.equal(parsed.longTerm.length, 4)
  assert.deepEqual(parsed.longTerm.map(item => item.category), ['preferences', 'preferences', 'other', 'preferences'])
  assert.equal(parsed.longTerm[1].title, '第一行自动作标题。')
  assert.equal(parsed.longTerm[1].summary, '第一行自动作标题。 第二行内容。')
  assert.equal(parsed.longTerm[2].summary, '归入 other。')
  assert.equal(parsed.longTerm[3].summary, '这段内容会派生出索引摘要。')
  assert.deepEqual(parsed.workspace, [{ title: '测试命令', summary: '使用 npm test', content: '提交前运行 npm test。' }])
})

test('parseExtractionResponse handles braces inside strings and rejects malformed answers', () => {
  const parsed = parseExtractionResponse('prefix {"workspace":[{"title":"JSON {x}","content":"文字包含 } 和 { 以及 \\\"引号\\\"。"}],"longTerm":[]} suffix')
  assert.equal(parsed.workspace[0].title, 'JSON {x}')
  assert.equal(parsed.workspace[0].content, '文字包含 } 和 { 以及 "引号"。')
  assert.throws(() => parseExtractionResponse(''), /没有返回文本/)
  assert.throws(() => parseExtractionResponse('no object'), /不是 JSON 对象/)
  assert.throws(() => parseExtractionResponse('{"longTerm": ['), /不完整/)
  assert.throws(() => parseExtractionResponse('{"unknown": true}'), /缺少 longTerm 和 workspace/)
  assert.throws(() => parseExtractionResponse('{"longTerm": {}, "workspace": []}'), /longTerm 必须是数组/)
  assert.deepEqual(parseExtractionResponse('{"longTerm":[],"workspace":[]}'), { longTerm: [], workspace: [] })
})

test('prompt fitting stays within budgets and keeps the first request and final conclusion', () => {
  const long = '开头内容。' + '中间内容'.repeat(5000) + '最终结论。'
  const messages = [
    { role: 'user', text: long },
    { role: 'assistant', text: '中间过程'.repeat(3000) },
    { role: 'assistant', text: long },
  ]
  const { messages: fitted, omittedMessages } = fitMessages(messages, 1200)
  assert.ok(JSON.stringify({ messages: fitted, omittedMessages }).length < 1400)
  assert.ok(fitted.length >= 2)
  assert.ok(fitted[0].text.startsWith('开头内容。'))
  assert.ok(fitted.at(-1).text.endsWith('最终结论。'))
  assert.match(fitted[0].text, /中间省略/)
  assert.ok(omittedMessages >= 0)

  const existing = {
    longTerm: {
      index: 'index',
      files: [{ file: 'knowledge.md', label: '知识', sections: Array.from({ length: 50 }, (_, index) => ({
        id: `S${index + 1}`, title: `标题 ${index + 1}`, summary: `概要 ${index + 1}`, content: `正文 ${index + 1} `.repeat(30),
      })) }],
    },
    workspace: { path: 'memory.md', exists: true, sections: [{ id: 'W01', title: '工作区', summary: '概要', content: '内容'.repeat(500) }] },
  }
  const fittedExisting = fitExistingMemory(existing, 2500)
  assert.ok(JSON.stringify(fittedExisting).length <= 2500)
  assert.equal(fittedExisting.truncated, true)
  const payload = buildExtractionPayload(makeJob('/tmp/workspace', messages), existing, { maxInputChars: 1200, maxExistingChars: 2500 })
  assert.equal(payload.turn.messages.at(-1).role, 'assistant')
  assert.ok(JSON.stringify(payload).length < 4000)
  assert.equal('system' in payload, false)
  assert.equal('systemPrompt' in payload, false)
})

test('collectModelText assembles text deltas in block order and rejects failed or truncated finishes', async () => {
  const llm = {
    async *stream() {
      yield { type: 'text-delta', index: 1, text: ' world' }
      yield { type: 'text-delta', index: 0, text: 'hello' }
      yield { type: 'reasoning-delta', index: 2, text: 'hidden' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
  assert.equal(await collectModelText(llm, {}), 'hello world')
  const blockOnly = { async *stream() { yield { type: 'block-end', index: 0, block: { type: 'text', text: 'final' } }; yield { type: 'finish', reason: { kind: 'stop' } } } }
  assert.equal(await collectModelText(blockOnly, {}), 'final')
  const failed = { async *stream() { yield { type: 'finish', reason: { kind: 'error', failure: { code: 'RATE_LIMIT', message: 'slow down' } } } } }
  await assert.rejects(collectModelText(failed, {}), /slow down/)
  const truncated = { async *stream() { yield { type: 'text-delta', index: 0, text: '{}' }; yield { type: 'finish', reason: { kind: 'max-tokens' } } } }
  await assert.rejects(collectModelText(truncated, {}), /maxTokens/)
  const empty = { async *stream() { yield { type: 'finish', reason: { kind: 'stop' } } } }
  await assert.rejects(collectModelText(empty, {}), /没有返回文本/)
  const noFinish = { async *stream() { yield { type: 'text-delta', index: 0, text: 'x' } } }
  await assert.rejects(collectModelText(noFinish, {}), /终止原因/)
})

test('pipeline extracts, writes, semantically dedupes, and doesn’t touch files for empty results', async () => {
  const { root, cwd, memoryDir, store } = await fixture()
  try {
    const llm = scriptedLlm([
      () => memoryAnswer(
        [
          { category: 'preferences', title: '默认中文', summary: '沟通语言', content: '用户默认使用简体中文沟通。' },
          { category: 'knowledge', title: '日志格式', summary: '使用 zstd', content: '本机 DSH 会话日志是 zstd 压缩的 JSONL。' },
        ],
        [{ title: '测试命令', summary: '使用 npm test', content: '工作区的测试命令是 npm test。' }],
      ),
      () => memoryAnswer(
        [
          { category: 'preferences', title: '重复偏好', summary: '重复', content: '用户默认使用简体中文沟通！' },
          { category: 'preferences', title: '回答风格', summary: '简洁', content: '用户偏好简洁、先给结论的回答。' },
        ],
        [{ title: '重复命令', summary: '重复', content: '工作区的测试命令是 npm test。' }],
      ),
      () => memoryAnswer([], []),
    ])
    const config = resolveConfig({ memoryDir, maxAttempts: 1, maxTokens: 2048, temperature: 0.2 })
    const pipeline = new MemoryPipeline({ store, llm, config, logger: quietLogger })
    pipeline.enqueue(makeJob(cwd, [{ role: 'user', text: '我默认用中文，这个项目用 npm test。' }, { role: 'assistant', text: '记住了。' }], 1))
    await pipeline.idle()
    assert.equal(llm.calls.length, 1)
    assert.equal(llm.calls[0].provider, 'fake-provider')
    assert.equal(llm.calls[0].model, 'fake-model')
    assert.equal(llm.calls[0].maxTokens, 2048)
    assert.equal(llm.calls[0].temperature, 0.2)
    assert.equal(llm.calls[0].sessionId, 'session-test')
    assert.match(llm.calls[0].system, /记忆整理器/)
    assert.ok(llm.calls[0].messages[0].content[0].text.includes('我默认用中文'))
    assert.equal(llm.calls[0].tools, undefined, 'extractor has no tool access')

    const detail = await readFile(path.join(memoryDir, 'preferences.md'), 'utf8')
    assert.deepEqual(parseLongTermFile(detail, 'preferences.md').sections.map(item => item.id), ['S01'])
    assert.ok((await readFile(path.join(memoryDir, 'knowledge.md'), 'utf8')).includes('zstd'))
    assert.deepEqual(parseWorkspaceMemory(await readFile(path.join(cwd, 'memory.md'), 'utf8')).sections.map(item => item.id), ['W01'])

    pipeline.enqueue(makeJob(cwd, [{ role: 'user', text: '回答简洁一点。' }], 2))
    await pipeline.idle()
    assert.equal(llm.calls.length, 2)
    assert.ok(llm.calls[1].messages[0].content[0].text.includes('用户默认使用简体中文沟通。'), 'existing memory is sent only to the auxiliary dedupe/extract call')
    const afterSecond = parseLongTermFile(await readFile(path.join(memoryDir, 'preferences.md'), 'utf8'), 'preferences.md')
    assert.deepEqual(afterSecond.sections.map(item => item.id), ['S01', 'S02'])
    assert.equal(afterSecond.sections[1].title, '回答风格')
    assert.equal(parseWorkspaceMemory(await readFile(path.join(cwd, 'memory.md'), 'utf8')).sections.length, 1)

    const workspaceBefore = await readFile(path.join(cwd, 'memory.md'), 'utf8')
    const globalBefore = await readFile(path.join(memoryDir, 'memory.md'), 'utf8')
    pipeline.enqueue(makeJob(cwd, [{ role: 'user', text: '谢谢！' }, { role: 'assistant', text: '不客气。' }], 3))
    await pipeline.idle()
    assert.equal(llm.calls.length, 3)
    assert.equal(await readFile(path.join(cwd, 'memory.md'), 'utf8'), workspaceBefore)
    assert.equal(await readFile(path.join(memoryDir, 'memory.md'), 'utf8'), globalBefore)
    pipeline.dispose()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('empty extraction and failed extraction create no memory files', async () => {
  const { root, cwd, memoryDir, store } = await fixture()
  try {
    const logger = { info() {}, warnings: [], warn(message) { this.warnings.push(message) } }
    const llm = scriptedLlm([
      () => memoryAnswer([], []),
      () => 'not json at all',
      () => '{"longTerm": "wrong type", "workspace": []}',
      () => memoryAnswer([{ category: 'preferences', title: '重试后成功', summary: '重试', content: '重试后保存的偏好。' }], []),
    ])
    const config = resolveConfig({ memoryDir, maxAttempts: 2, timeoutMs: 2000 })
    const pipeline = new MemoryPipeline({ store, llm, config, logger })
    pipeline.enqueue(makeJob(cwd, [{ role: 'user', text: '你好' }], 1))
    await pipeline.idle()
    await assert.rejects(stat(memoryDir), error => error.code === 'ENOENT')
    await assert.rejects(stat(path.join(cwd, 'memory.md')), error => error.code === 'ENOENT')

    pipeline.enqueue(makeJob(cwd, [{ role: 'user', text: '第一轮失败' }], 2))
    await pipeline.idle()
    assert.equal(llm.calls.length, 3, 'malformed answer is retried once')
    assert.equal(logger.warnings.filter(line => line.includes('将重试')).length, 1)
    assert.ok(logger.warnings.some(line => line.includes('记忆抽取失败')))
    await assert.rejects(stat(memoryDir), error => error.code === 'ENOENT')

    pipeline.enqueue(makeJob(cwd, [{ role: 'user', text: '重试成功' }], 3))
    await pipeline.idle()
    assert.equal(llm.calls.length, 4)
    assert.ok((await readFile(path.join(memoryDir, 'preferences.md'), 'utf8')).includes('重试后保存的偏好'))
    pipeline.dispose()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('normalizeFactText is used inside store so semantically repeated outputs never append', async () => {
  const { root, cwd, store } = await fixture()
  try {
    await store.applyExtracted(cwd, {
      longTerm: [{ category: 'preferences', title: '原始', summary: '摘要', content: '用户偏好暗色主题。' }],
      workspace: [],
    })
    const llm = scriptedLlm([
      () => memoryAnswer([{ category: 'preferences', title: '换个标题', summary: '换个摘要', content: '用户偏好暗色主题！' }], []),
      () => memoryAnswer([{ category: 'preferences', title: '更新偏好', summary: '暗色', content: '用户偏好暗色主题。' }, { category: 'preferences', title: '新偏好', summary: '新偏好', content: '用户偏好冗长解释。' }], []),
    ])
    const pipeline = new MemoryPipeline({ store, llm, config: resolveConfig({ memoryDir: store.memoryDir, maxAttempts: 1 }), logger: quietLogger })
    pipeline.enqueue(makeJob(cwd, [{ role: 'user', text: '随意' }], 1))
    await pipeline.idle()
    assert.equal(parseLongTermFile(await readFile(path.join(store.memoryDir, 'preferences.md'), 'utf8'), 'preferences.md').sections.length, 1)
    pipeline.enqueue(makeJob(cwd, [{ role: 'user', text: '随意' }], 2))
    await pipeline.idle()
    const sections = parseLongTermFile(await readFile(path.join(store.memoryDir, 'preferences.md'), 'utf8'), 'preferences.md').sections
    assert.deepEqual(sections.map(item => item.title), ['原始', '新偏好'])
    pipeline.dispose()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('pipeline serializes queued turns, retries transient finish errors, and aborts on dispose', async () => {
  const { root, cwd, store } = await fixture()
  try {
    let active = 0
    let maxActive = 0
    let callCount = 0
    const handlers = []
    const llm = {
      async *stream(options) {
        const index = callCount++
        active++
        maxActive = Math.max(maxActive, active)
        try {
          const handler = handlers[Math.min(index, handlers.length - 1)]
          const result = await handler(options, index)
          yield { type: 'text-delta', index: 0, text: result }
          yield { type: 'finish', reason: { kind: 'stop' } }
        } finally {
          active--
        }
      },
    }
    const config = resolveConfig({ memoryDir: store.memoryDir, maxAttempts: 2, timeoutMs: 2000 })
    const pipeline = new MemoryPipeline({ store, llm, config, logger: quietLogger })
    handlers.push(
      async () => { await new Promise(resolve => setTimeout(resolve, 25)); return memoryAnswer([{ category: 'knowledge', title: '事实一', summary: '一', content: '第一个事实。' }], []) },
      async () => { await new Promise(resolve => setTimeout(resolve, 5)); return memoryAnswer([], [{ title: '工作区事实', summary: '甲', content: '工作区订阅。' }]) },
    )
    pipeline.enqueue(makeJob(cwd, [{ role: 'user', text: '一' }], 1))
    pipeline.enqueue(makeJob(cwd, [{ role: 'user', text: '二' }], 2))
    await pipeline.idle()
    assert.equal(maxActive, 1)
    assert.equal(callCount, 2)
    assert.ok((await readFile(path.join(store.memoryDir, 'knowledge.md'), 'utf8')).includes('第一个事实'))
    assert.ok((await readFile(path.join(cwd, 'memory.md'), 'utf8')).includes('工作区订阅'))

    // A failed first attempt is retried and the second succeeds on the same turn.
    const retryLlm = scriptedLlm([
      () => ({ chunks: [{ type: 'text-delta', index: 0, text: 'ignored' }], finish: { kind: 'error', failure: { code: 'RATE_LIMIT', message: 'rate limited' } } }),
      () => memoryAnswer([{ category: 'profile', title: '角色', summary: '后端', content: '用户是后端工程师。' }], []),
    ])
    const retryPipeline = new MemoryPipeline({ store, llm: retryLlm, config: resolveConfig({ memoryDir: store.memoryDir, maxAttempts: 2 }), logger: quietLogger })
    retryPipeline.enqueue(makeJob(cwd, [{ role: 'user', text: '我是后端工程师。' }], 3))
    await retryPipeline.idle()
    assert.equal(retryLlm.calls.length, 2)
    assert.ok((await readFile(path.join(store.memoryDir, 'profile.md'), 'utf8')).includes('后端工程师'))
    retryPipeline.dispose()

    let startedResolve
    const started = new Promise(resolve => { startedResolve = resolve })
    let abortedResolve
    const aborted = new Promise(resolve => { abortedResolve = resolve })
    const blockingLlm = {
      async *stream(options) {
        startedResolve()
        try {
          await new Promise((resolve, reject) => {
            if (options.signal.aborted) { reject(options.signal.reason); return }
            options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true })
          })
          yield { type: 'text-delta', index: 0, text: memoryAnswer([], []) }
          yield { type: 'finish', reason: { kind: 'stop' } }
        } finally {
          abortedResolve()
        }
      },
    }
    const blocking = new MemoryPipeline({ store, llm: blockingLlm, config: resolveConfig({ memoryDir: store.memoryDir, maxAttempts: 1 }), logger: quietLogger })
    blocking.enqueue(makeJob(cwd, [{ role: 'user', text: '不要保存此轮' }], 4))
    await started
    blocking.enqueue(makeJob(cwd, [{ role: 'user', text: '队列中的也不保存' }], 5))
    blocking.dispose()
    await aborted
    await blocking.idle()
    assert.ok(!(await readFile(path.join(store.memoryDir, 'knowledge.md'), 'utf8')).includes('不要保存'))
    pipeline.dispose()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
