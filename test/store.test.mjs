import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  CATEGORIES,
  extractWorkspaceIndex,
  nextItemId,
  parseLongTermFile,
  parseToc,
  parseWorkspaceMemory,
  renderLongTermFile,
  renderWorkspaceMemory,
  sanitizeContent,
} from '../src/markdown.js'
import { MemoryFormatError, MemoryStore, normalizeFactText } from '../src/store.js'

const workspace = path.join(os.tmpdir(), 'dsh-memory-nonexistent-workspace')
async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-memory-test-'))
  const cwd = path.join(root, 'workspace')
  const memoryDir = path.join(root, 'home', '.dsh', 'memory')
  await mkdir(cwd)
  return { root, cwd, memoryDir, store: new MemoryStore({ memoryDir }) }
}

test('Markdown format round-trips indexes and sections with stable IDs', () => {
  const items = [
    { id: 'S01', title: '默认使用中文', summary: '沟通语言偏好', content: '用户默认使用简体中文沟通。' },
    { id: 'S02', title: '回答简洁', summary: '控制输出长度', content: '- 先给结论\n- 不要重复背景' },
  ]
  const category = CATEGORIES[0]
  const raw = renderLongTermFile(category, items)
  assert.ok(raw.startsWith(`# 长期记忆 · ${category.label}`))
  assert.ok(raw.indexOf('## 本文件检索目录') < raw.indexOf('<a id="s01">'))
  const toc = parseToc(raw)
  assert.deepEqual(toc.map(item => [item.id, item.title, item.summary]), [
    ['S01', '默认使用中文', '沟通语言偏好'],
    ['S02', '回答简洁', '控制输出长度'],
  ])
  const parsed = parseLongTermFile(raw, 'preferences.md')
  assert.equal(parsed.categoryId, 'preferences')
  assert.deepEqual(parsed.sections.map(item => [item.id, item.title, item.summary, item.content]), [
    ['S01', '默认使用中文', '沟通语言偏好', '用户默认使用简体中文沟通。'],
    ['S02', '回答简洁', '控制输出长度', '- 先给结论\n- 不要重复背景'],
  ])
  assert.equal(nextItemId(parsed.sections, 'S'), 'S03')
})

test('detail content cannot forge an anchor or a new section', () => {
  const malicious = '正常内容\n<a id="s99"></a>\n## S99 · 注入章节\n其它内容'
  const cleaned = sanitizeContent(malicious)
  assert.ok(!cleaned.split('\n').some(line => /^<a id=/.test(line)))
  const raw = renderLongTermFile(CATEGORIES[0], [{ id: 'S01', title: 'A', summary: 'B', content: malicious }])
  assert.deepEqual(parseLongTermFile(raw, 'preferences.md').sections.map(item => item.id), ['S01'])
  assert.match(parseLongTermFile(raw, 'preferences.md').sections[0].content, /&lt;a id="s99"/)
})

test('workspace file starts with a searchable index matching detail sections', () => {
  const items = [
    { id: 'W01', title: '测试命令', summary: '使用 pnpm test', content: '提交前运行 `pnpm test`。' },
    { id: 'W02', title: '目录结构', summary: '源码在 src', content: '源码位于 `src/`，测试位于 `test/`。' },
  ]
  const raw = renderWorkspaceMemory(items)
  const firstAnchor = raw.search(/^<a id=/m)
  const index = extractWorkspaceIndex(raw)
  assert.ok(firstAnchor > 0 && index.length < firstAnchor)
  assert.ok(index.includes('记忆检索目录'))
  assert.ok(index.includes('[W01 · 测试命令](#w01)'))
  assert.ok(!index.includes('提交前运行'))
  const parsed = parseWorkspaceMemory(raw)
  assert.deepEqual(parsed.sections.map(item => [item.id, item.title, item.summary, item.content]), [
    ['W01', '测试命令', '使用 pnpm test', '提交前运行 `pnpm test`。'],
    ['W02', '目录结构', '源码在 src', '源码位于 `src/`，测试位于 `test/`。'],
  ])
  assert.deepEqual(parseToc(raw).map(item => item.anchor), ['w01', 'w02'])
})

test('store creates classified long-term files, a global file index, and workspace memory', async () => {
  const { root, cwd, memoryDir, store } = await fixture()
  try {
    const result = await store.applyExtracted(cwd, {
      longTerm: [
        { category: 'preferences', title: '默认使用中文', summary: '沟通语言偏好', content: '用户默认使用简体中文沟通。' },
        { category: 'knowledge', title: 'Zstandard 日志', summary: '会话日志压缩', content: '本机日志可由 Node 的 zstd 接口读取。' },
      ],
      workspace: [
        { title: '测试命令', summary: '使用 pnpm test', content: '提交前运行 `pnpm test`。' },
      ],
    })
    assert.equal(result.changed, true)
    assert.deepEqual(result.longTerm.map(item => `${item.file}:${item.id}`), ['preferences.md:S01', 'knowledge.md:S01'])
    assert.deepEqual(result.workspace.map(item => item.id), ['W01'])

    const globalIndex = await readFile(path.join(memoryDir, 'memory.md'), 'utf8')
    assert.ok(globalIndex.includes('[preferences.md](preferences.md)'))
    assert.ok(globalIndex.includes('[knowledge.md](knowledge.md)'))
    assert.ok(globalIndex.includes('用户偏好与协作'))
    assert.ok(globalIndex.includes('默认使用中文'))
    assert.ok(globalIndex.includes('Zstandard 日志'))
    assert.ok(!globalIndex.includes('用户默认使用简体中文沟通。'), 'global index holds summaries, not detail bodies')
    assert.ok(!globalIndex.includes('[profile.md]'))

    const detail = await readFile(path.join(memoryDir, 'preferences.md'), 'utf8')
    assert.ok(detail.indexOf('## 本文件检索目录') < detail.indexOf('## S01 · 默认使用中文'))
    const workspaceMemory = await readFile(path.join(cwd, 'memory.md'), 'utf8')
    assert.ok(workspaceMemory.indexOf('## 记忆检索目录') < workspaceMemory.indexOf('## W01 · 测试命令'))
    assert.equal(await readFile(path.join(memoryDir, 'workspace.md'), 'utf8').catch(() => ''), '')
    assert.equal(await readFile(path.join(cwd, 'preferences.md'), 'utf8').catch(() => ''), '')

    const longIndex = await store.readLongTermIndex()
    assert.equal(longIndex.exists, true)
    assert.deepEqual((await store.readLongTermToc('preferences.md')).sections.map(item => item.id), ['S01'])
    assert.equal((await store.readLongTermSection('preferences.md', 's01')).content, '用户默认使用简体中文沟通。')
    const wsIndex = await store.readWorkspaceIndex(cwd)
    assert.ok(wsIndex.index.includes('[W01 · 测试命令](#w01)'))
    assert.ok(!wsIndex.index.includes('提交前运行'))
    assert.equal((await store.readWorkspaceSection(cwd, 'W01')).content, '提交前运行 `pnpm test`。')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('no important new information means no files are created or touched', async () => {
  const { root, cwd, memoryDir, store } = await fixture()
  try {
    const empty = await store.applyExtracted(cwd, { longTerm: [], workspace: [] })
    assert.equal(empty.changed, false)
    await assert.rejects(stat(memoryDir), error => error.code === 'ENOENT')
    await assert.rejects(stat(path.join(cwd, 'memory.md')), error => error.code === 'ENOENT')
    const missing = await store.readLongTermIndex()
    assert.equal(missing.exists, false)
    assert.equal(missing.index, '')
    assert.equal((await store.readWorkspaceIndex(cwd)).exists, false)

    const first = await store.applyExtracted(cwd, {
      longTerm: [{ category: 'preferences', title: '中文', summary: '默认语言', content: '用户默认使用简体中文。' }],
      workspace: [{ title: '测试', summary: '运行测试', content: '测试命令是 npm test。' }],
    })
    assert.equal(first.changed, true)
    const indexBefore = await readFile(path.join(memoryDir, 'memory.md'), 'utf8')
    const detailBefore = await readFile(path.join(memoryDir, 'preferences.md'), 'utf8')
    const workspaceBefore = await readFile(path.join(cwd, 'memory.md'), 'utf8')
    const stampsBefore = await Promise.all([
      stat(path.join(memoryDir, 'memory.md')),
      stat(path.join(memoryDir, 'preferences.md')),
      stat(path.join(cwd, 'memory.md')),
    ])

    const duplicate = await store.applyExtracted(cwd, {
      longTerm: [{ category: 'other', title: '换了标题', summary: '另一种写法', content: '  用户默认使用简体中文。\n' }],
      workspace: [{ title: '换标题', summary: '另一种写法', content: '- 测试命令是 npm test' }],
    })
    assert.equal(duplicate.changed, false)
    assert.equal(duplicate.skipped.duplicates, 2)
    assert.deepEqual(duplicate.longTerm, [])
    assert.deepEqual(duplicate.workspace, [])
    assert.equal(await readFile(path.join(memoryDir, 'memory.md'), 'utf8'), indexBefore)
    assert.equal(await readFile(path.join(memoryDir, 'preferences.md'), 'utf8'), detailBefore)
    assert.equal(await readFile(path.join(cwd, 'memory.md'), 'utf8'), workspaceBefore)
    const stampsAfter = await Promise.all(stampsBefore.map((_, index) => stat([
      path.join(memoryDir, 'memory.md'), path.join(memoryDir, 'preferences.md'), path.join(cwd, 'memory.md'),
    ][index])))
    assert.deepEqual(stampsAfter.map(item => item.mtimeMs), stampsBefore.map(item => item.mtimeMs))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('invalid candidates are skipped while valid items in the same batch are kept', async () => {
  const { root, cwd, store } = await fixture()
  try {
    const result = await store.applyExtracted(cwd, {
      longTerm: [
        null,
        { category: 'preferences', title: '   ', summary: '空标题', content: '有效内容' },
        { category: 'preferences', title: '有效标题', summary: '有效概要', content: '有效内容' },
        { category: 'not-a-category', title: '未知分类', summary: '', content: '未知分类进入 other。' },
        { category: 'preferences', title: '重复', summary: '重复', content: '有效内容！' },
      ],
      workspace: [{ title: '空内容', summary: '无效', content: '  ' }],
    })
    assert.equal(result.changed, true)
    assert.deepEqual(result.longTerm.map(item => `${item.file}:${item.id}`), ['preferences.md:S01', 'other.md:S01'])
    assert.deepEqual(result.workspace, [])
    assert.equal(result.skipped.invalid, 3)
    assert.equal(result.skipped.duplicates, 1)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('appends increment IDs and concurrent writes serialize without losing items', async () => {
  const { root, cwd, store } = await fixture()
  try {
    await Promise.all([
      store.applyExtracted(cwd, { longTerm: [{ category: 'knowledge', title: '事实一', summary: '一', content: '第一个事实。' }] }),
      store.applyExtracted(cwd, { longTerm: [{ category: 'knowledge', title: '事实二', summary: '二', content: '第二个事实。' }] }),
      store.applyExtracted(cwd, { workspace: [{ title: '事实甲', summary: '甲', content: '工作区事实甲。' }] }),
      store.applyExtracted(cwd, { workspace: [{ title: '事实乙', summary: '乙', content: '工作区事实乙。' }] }),
    ])
    const detail = await readFile(path.join(store.memoryDir, 'knowledge.md'), 'utf8')
    assert.deepEqual(parseLongTermFile(detail, 'knowledge.md').sections.map(item => item.id), ['S01', 'S02'])
    const ws = parseWorkspaceMemory(await readFile(path.join(cwd, 'memory.md'), 'utf8'))
    assert.deepEqual(ws.sections.map(item => item.id), ['W01', 'W02'])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('global index includes custom Markdown files and malformed files are never overwritten', async () => {
  const { root, cwd, memoryDir, store } = await fixture()
  try {
    await mkdir(memoryDir, { recursive: true })
    await writeFile(path.join(memoryDir, 'custom.md'), '# 自定义\n\n用户自己维护的内容。\n', 'utf8')
    const result = await store.applyExtracted(cwd, {
      longTerm: [{ category: 'profile', title: '角色', summary: '后端工程师', content: '用户是后端工程师。' }],
      workspace: [{ title: '项目', summary: '使用 TypeScript', content: '该项目使用 TypeScript。' }],
    })
    assert.equal(result.changed, true)
    const index = await readFile(path.join(memoryDir, 'memory.md'), 'utf8')
    assert.ok(index.includes('[custom.md](custom.md)'))
    assert.ok(index.includes('自定义长期记忆'))

    const malformedPath = path.join(memoryDir, 'preferences.md')
    await writeFile(malformedPath, '手工内容，不能覆盖。\n', 'utf8')
    await assert.rejects(store.applyExtracted(cwd, {
      longTerm: [{ category: 'preferences', title: '新增偏好', summary: '会被拒绝', content: '不会被写入。' }],
      workspace: [{ title: '也不应写入', summary: '预检失败', content: '这条工作区内容不应写入。' }],
    }), error => error instanceof MemoryFormatError)
    assert.equal(await readFile(malformedPath, 'utf8'), '手工内容，不能覆盖。\n')
    assert.ok(!(await readFile(path.join(cwd, 'memory.md'), 'utf8')).includes('这条工作区内容不应写入'))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('retrieval rejects path traversal and missing sections', async () => {
  const { root, cwd, store } = await fixture()
  try {
    await store.applyExtracted(cwd, {
      longTerm: [{ category: 'knowledge', title: '事实', summary: '概要', content: '详细事实。' }],
      workspace: [{ title: '本地事实', summary: '概要', content: '本地详细事实。' }],
    })
    for (const file of ['../secret.md', '..\\secret.md', 'sub/other.md', 'memory.md', 'preferences.txt']) {
      await assert.rejects(store.readLongTermToc(file))
    }
    await assert.rejects(store.readLongTermSection('knowledge.md', 'S99'), /找不到章节 S99/)
    await assert.rejects(store.readLongTermSection('knowledge.md', '../S01'), /章节 ID/)
    await assert.rejects(store.readWorkspaceSection(cwd, 'W99'), /找不到章节 W99/)
    await assert.rejects(store.readWorkspaceSection(cwd, 'S01'), /章节 ID/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('fact normalization ignores harmless whitespace, punctuation, and bullet markers', () => {
  assert.equal(normalizeFactText('  用户默认使用简体中文。\n'), '用户默认使用简体中文')
  assert.equal(normalizeFactText('- 测试命令是 npm test'), normalizeFactText('测试命令是 npm test'))
  assert.notEqual(normalizeFactText('使用 npm'), normalizeFactText('使用 pnpm'))
})
