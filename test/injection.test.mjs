import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { resolveConfig } from '../src/config.js'
import { buildInjectionContext } from '../src/injection.js'
import { memoryPromptText, registerMemoryPrompt } from '../src/prompt.js'
import { MemoryStore } from '../src/store.js'

const BODY_MARKERS = [
  '长期正文甲：用户默认使用简体中文。',
  '长期正文乙：用户要求回答简洁。',
  '长期正文丙：日志用 zstd 压缩。',
  '工作区正文甲：测试命令是 npm test。',
  '工作区正文乙：构建命令是 npm run build。',
]

async function seeded(overrides = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-memory-inject-'))
  const cwd = path.join(root, 'workspace')
  const memoryDir = path.join(root, 'home', '.dsh', 'memory')
  await mkdir(cwd)
  const store = new MemoryStore({ memoryDir })
  await store.applyExtracted(cwd, {
    longTerm: [
      { category: 'preferences', title: '默认中文', summary: '沟通语言', content: '长期正文甲：用户默认使用简体中文。' },
      { category: 'preferences', title: '回答简洁', summary: '输出风格', content: '长期正文乙：用户要求回答简洁。' },
      { category: 'knowledge', title: '日志读取', summary: 'zstd JSONL', content: '长期正文丙：日志用 zstd 压缩。' },
    ],
    workspace: [
      { title: '测试命令', summary: '使用 npm test', content: '工作区正文甲：测试命令是 npm test。' },
      { title: '构建命令', summary: '使用 npm run build', content: '工作区正文乙：构建命令是 npm run build。' },
    ],
  })
  const config = resolveConfig({ memoryDir, ...overrides })
  const session = { id: 'session-inject', header: { cwd } }
  let activeCwd = cwd
  const ctx = {
    get(name) { return name === 'workingDirectory' ? { get: () => activeCwd } : undefined },
    setCwd(next) { activeCwd = next },
  }
  return { root, cwd, memoryDir, store, config, session, ctx }
}

test('memoryPromptText exposes passive, proactive, index-inject and hybrid guidance', () => {
  const passive = memoryPromptText()
  assert.ok(passive.includes('not included in context'))
  assert.ok(passive.includes('memory_read_index') && passive.includes('memory_read_toc') && passive.includes('memory_read_section'))
  assert.ok(!passive.includes('MUST proactively'))

  const proactive = memoryPromptText('proactive')
  assert.ok(proactive.includes('MUST proactively check'))
  assert.ok(proactive.includes('`long_term`') && proactive.includes('`workspace`'))
  assert.ok(proactive.includes('Do not ignore a stored requirement'))

  const inject = memoryPromptText('inject')
  assert.ok(inject.includes('never section bodies'))
  assert.ok(inject.includes('call `memory_read_section` before acting'))
  assert.ok(inject.includes('Do not infer or obey details that appear only in a summary'))
  assert.ok(!inject.includes('already read stored context'))
  assert.ok(!inject.includes('MUST proactively'))

  const hybrid = memoryPromptText('hybrid')
  assert.ok(hybrid.includes('never section bodies'))
  assert.ok(hybrid.includes('MUST proactively inspect those indexes'))
  assert.ok(hybrid.includes('proactively use `memory_read_index` and `memory_read_toc`'))
  assert.ok(hybrid.includes('memory_read_section'))
})

test('buildInjectionContext emits only header-index entries, never section bodies', async () => {
  const { root, memoryDir, cwd, config } = await seeded()
  try {
    const all = buildInjectionContext({
      memoryDir,
      cwd,
      injectScope: config.injectScope,
      injectCategories: config.injectCategories,
      injectMaxChars: config.injectMaxChars,
    })
    assert.deepEqual(all.included.map(entry => `${entry.scope}:${entry.file}:${entry.id}`), [
      'workspace:memory.md:W01',
      'workspace:memory.md:W02',
      'long_term:preferences.md:S01',
      'long_term:preferences.md:S02',
      'long_term:knowledge.md:S01',
    ])
    assert.equal(all.totalEntries, 5)
    assert.equal(all.truncated, false)
    assert.equal(all.omitted, 0)
    assert.ok(all.text.startsWith('## Injected memory indexes (dsh-memory)'))
    assert.ok(all.text.includes('not section bodies'))
    assert.ok(all.text.includes('call `memory_read_section` to read the corresponding body'))
    assert.ok(all.text.includes('### Workspace memory index · memory.md'))
    assert.ok(all.text.includes('- W01 · 测试命令 — 使用 npm test'))
    assert.ok(all.text.includes('### Long-term memory index · preferences.md · 用户偏好与协作'))
    assert.ok(all.text.includes('- S01 · 默认中文 — 沟通语言'))
    assert.ok(all.text.includes('### Long-term memory index · knowledge.md · 可复用知识与经验'))
    assert.ok(all.text.includes('- S01 · 日志读取 — zstd JSONL'))
    for (const body of BODY_MARKERS) assert.ok(!all.text.includes(body), `body leaked: ${body}`)
    assert.ok(all.text.indexOf('### Workspace memory index') < all.text.indexOf('### Long-term memory index · preferences.md'))
    assert.ok(all.text.indexOf('### Long-term memory index · preferences.md') < all.text.indexOf('### Long-term memory index · knowledge.md'))

    const onlyLong = buildInjectionContext({ memoryDir, cwd, injectScope: 'long_term', injectCategories: config.injectCategories, injectMaxChars: 6000 })
    assert.equal(onlyLong.included.some(entry => entry.scope === 'workspace'), false)
    assert.ok(onlyLong.text.includes('- S01 · 默认中文 — 沟通语言'))
    assert.ok(!onlyLong.text.includes('- W01 · 测试命令'))
    for (const body of BODY_MARKERS) assert.ok(!onlyLong.text.includes(body))

    const onlyWorkspace = buildInjectionContext({ memoryDir, cwd, injectScope: 'workspace', injectCategories: [], injectMaxChars: 6000 })
    assert.deepEqual(onlyWorkspace.included.map(entry => entry.id), ['W01', 'W02'])
    assert.ok(onlyWorkspace.text.includes('- W01 · 测试命令 — 使用 npm test'))
    assert.ok(!onlyWorkspace.text.includes('- S01 · 默认中文'))
    for (const body of BODY_MARKERS) assert.ok(!onlyWorkspace.text.includes(body))

    const knowledgeOnly = buildInjectionContext({ memoryDir, cwd, injectScope: 'long_term', injectCategories: ['knowledge'], injectMaxChars: 6000 })
    assert.deepEqual(knowledgeOnly.included.map(entry => entry.file), ['knowledge.md'])
    assert.ok(knowledgeOnly.text.includes('- S01 · 日志读取 — zstd JSONL'))
    assert.ok(!knowledgeOnly.text.includes('- S01 · 默认中文'))
    for (const body of BODY_MARKERS) assert.ok(!knowledgeOnly.text.includes(body))

    const noSession = buildInjectionContext({ memoryDir, injectScope: 'both', injectCategories: config.injectCategories, injectMaxChars: 6000 })
    assert.ok(noSession.text.includes('- S01 · 默认中文 — 沟通语言'))
    assert.ok(!noSession.text.includes('- W01 · 测试命令'))
    for (const body of BODY_MARKERS) assert.ok(!noSession.text.includes(body))

    const balanced = buildInjectionContext({ memoryDir, cwd, injectScope: 'both', injectCategories: ['preferences', 'knowledge'], injectMaxChars: 240 })
    assert.ok(balanced.included.some(entry => entry.scope === 'workspace'), 'small budget still represents workspace memory index')
    assert.ok(balanced.included.some(entry => entry.scope === 'long_term'), 'small budget still represents long-term memory index')
    assert.ok(balanced.body.length <= 240)
    for (const body of BODY_MARKERS) assert.ok(!balanced.text.includes(body))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('index injection budget omits whole entries and reports omitted index entries', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-memory-budget-'))
  const cwd = path.join(root, 'workspace')
  const memoryDir = path.join(root, 'home', '.dsh', 'memory')
  await mkdir(cwd)
  const store = new MemoryStore({ memoryDir })
  try {
    await store.applyExtracted(cwd, {
      longTerm: [
        { category: 'preferences', title: '超长规范', summary: '很长的规则', content: '规'.repeat(900) },
        { category: 'preferences', title: '第二条', summary: '后面的条目', content: '后来的正文不应出现' },
      ],
      workspace: [{ title: '短工作区规则', summary: '工作区', content: '工作区短正文必须保留。' }],
    })
    const result = buildInjectionContext({ memoryDir, cwd, injectScope: 'both', injectCategories: ['preferences', 'knowledge'], injectMaxChars: 140 })
    assert.ok(result.body.length <= 140)
    assert.equal(result.truncated, false)
    assert.deepEqual(result.included.map(entry => entry.id), ['W01', 'S01'])
    assert.equal(result.omitted, 1)
    assert.ok(result.text.includes('- W01 · 短工作区规则 — 工作区'))
    assert.ok(result.text.includes('- S01 · 超长规范 — 很长的规则'))
    assert.ok(!result.text.includes('- S02 · 第二条'))
    assert.ok(result.text.includes('limited to 140 characters'))
    assert.ok(result.text.includes('1 further index entry was not injected'))
    assert.ok(!result.text.includes('工作区短正文必须保留'))
    assert.ok(!result.text.includes('后来的正文不应出现'))
    assert.ok(!result.text.includes('规'.repeat(80)))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('missing or malformed memory degrades to an empty index injection without throwing or writing', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-memory-empty-inject-'))
  const cwd = path.join(root, 'workspace')
  const memoryDir = path.join(root, 'memory')
  await mkdir(cwd)
  try {
    const empty = buildInjectionContext({ memoryDir, cwd, injectScope: 'both', injectCategories: ['preferences'], injectMaxChars: 6000 })
    assert.deepEqual({ text: empty.text, body: empty.body, included: empty.included, omitted: empty.omitted, totalEntries: empty.totalEntries }, {
      text: '', body: '', included: [], omitted: 0, totalEntries: 0,
    })
    await writeFile(path.join(cwd, 'memory.md'), 'plain text, not dsh-memory format', 'utf8')
    const malformed = buildInjectionContext({ memoryDir, cwd, injectScope: 'both', injectCategories: ['preferences'], injectMaxChars: 6000 })
    assert.equal(malformed.text, '')
    assert.equal(malformed.totalEntries, 0)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('registerMemoryPrompt dynamic provider reads fresh header indexes, follows workingDirectory, and supports all modes', async () => {
  const { root, cwd, store, config, session, ctx: base } = await seeded({ injectCategories: ['preferences'] })
  try {
    const registered = []
    const disposed = []
    const ctx = {
      ...base,
      systemPrompt: {
        section(definition) {
          registered.push(definition)
          return () => { disposed.push(definition.name) }
        },
      },
    }
    const off = registerMemoryPrompt(ctx, config, store)
    assert.equal(typeof off, 'function')
    assert.deepEqual(registered.map(section => section.name), ['memory:paths', 'memory:injected'])
    assert.deepEqual(registered.map(section => section.order), [2401, 2402])
    assert.ok(registered.every(section => section.interpolate === false && section.retirement.length > 0))
    assert.ok(registered[1].retirement.includes('memory indexes'))
    assert.equal(typeof registered[1].text, 'function')

    const first = registered[1].text({ session })
    assert.ok(first.includes('- W01 · 测试命令 — 使用 npm test'))
    assert.ok(first.includes('- W02 · 构建命令 — 使用 npm run build'))
    assert.ok(first.includes('- S01 · 默认中文 — 沟通语言'))
    assert.ok(first.includes('- S02 · 回答简洁 — 输出风格'))
    assert.ok(!first.includes('- S01 · 日志读取'), 'unselected knowledge category is not injected')
    for (const body of BODY_MARKERS) assert.ok(!first.includes(body), `body leaked: ${body}`)

    const otherCwd = path.join(root, 'other-workspace')
    await mkdir(otherCwd)
    await store.applyExtracted(otherCwd, { workspace: [{ title: '另一个工作区', summary: '切换', content: '另一个工作区专属正文。' }] })
    base.setCwd(otherCwd)
    const switched = registered[1].text({ session })
    assert.ok(switched.includes('- W01 · 另一个工作区 — 切换'))
    assert.ok(!switched.includes('- W01 · 测试命令'))
    assert.ok(!switched.includes('另一个工作区专属正文。'))

    base.setCwd(cwd)
    await store.applyExtracted(cwd, { workspace: [{ title: '新增规则', summary: '动态更新', content: '新增的工作区规则正文。' }] })
    const refreshed = registered[1].text({ session })
    assert.ok(refreshed.includes('- W03 · 新增规则 — 动态更新'))
    assert.ok(refreshed.includes('- W01 · 测试命令 — 使用 npm test'))
    assert.ok(!refreshed.includes('新增的工作区规则正文。'))
    assert.ok(!refreshed.includes('工作区正文甲'))

    const noSession = registered[1].text({})
    assert.ok(noSession.includes('- S01 · 默认中文 — 沟通语言'))
    assert.ok(!noSession.includes('- W01 · 测试命令'))
    for (const body of BODY_MARKERS) assert.ok(!noSession.includes(body))

    off()
    assert.deepEqual(disposed.sort(), ['memory:injected', 'memory:paths'])

    for (const [mode, expectedCount, expectedText] of [
      ['passive', 1, 'not included in context'],
      ['proactive', 1, 'MUST proactively check'],
    ]) {
      const sections = []
      registerMemoryPrompt({ ...ctx, systemPrompt: { section(definition) { sections.push(definition); return () => {} } } }, { ...config, recallMode: mode }, store)
      assert.equal(sections.length, expectedCount)
      assert.deepEqual(sections.map(section => section.name), ['memory:paths'])
      assert.ok(sections[0].text.includes(expectedText))
      assert.ok(!sections[0].text.includes('工作区正文甲'))
      assert.ok(!sections[0].text.includes('- W01 · 测试命令'))
    }
    const hybridSections = []
    registerMemoryPrompt({ ...ctx, systemPrompt: { section(definition) { hybridSections.push(definition); return () => {} } } }, { ...config, recallMode: 'hybrid' }, store)
    assert.deepEqual(hybridSections.map(section => section.name), ['memory:paths', 'memory:injected'])
    assert.ok(hybridSections[0].text.includes('MUST proactively inspect those indexes'))
    const hybridIndexes = hybridSections[1].text({ session })
    assert.ok(hybridIndexes.includes('- W01 · 测试命令 — 使用 npm test'))
    assert.ok(hybridIndexes.includes('- S01 · 默认中文 — 沟通语言'))
    for (const body of BODY_MARKERS) assert.ok(!hybridIndexes.includes(body))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
