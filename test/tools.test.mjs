import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { memoryPromptText, registerMemoryPrompt } from '../src/prompt.js'
import { MemoryStore } from '../src/store.js'
import { createMemoryTools, resolveWorkspaceRoot } from '../src/tools.js'

async function seeded() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-memory-tools-'))
  const cwd = path.join(root, 'workspace')
  const memoryDir = path.join(root, 'home', '.dsh', 'memory')
  const { mkdir } = await import('node:fs/promises')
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
  const session = { id: 'session-one', header: { cwd } }
  const ctx = {
    workingDirectory: { get: () => cwd },
    get(name) { return name === 'workingDirectory' ? this.workingDirectory : undefined },
  }
  const tools = Object.fromEntries(createMemoryTools(ctx, store).map(tool => [tool.name, tool]))
  const exec = { agent: { session } }
  return { root, cwd, memoryDir, store, session, ctx, tools, exec }
}

test('memory prompt names both files and retrieval tools without containing memory bodies', async () => {
  const { root, memoryDir, cwd } = await seeded()
  try {
    const prompt = memoryPromptText()
    assert.ok(prompt.includes('~/.dsh/memory/memory.md'))
    assert.ok(prompt.includes('`memory.md` in the current workspace root'))
    assert.ok(prompt.includes('memory_read_index'))
    assert.ok(prompt.includes('memory_read_toc'))
    assert.ok(prompt.includes('memory_read_section'))
    const [detail, index, workspaceMemory] = await Promise.all([
      readFile(path.join(memoryDir, 'preferences.md'), 'utf8'),
      readFile(path.join(memoryDir, 'memory.md'), 'utf8'),
      readFile(path.join(cwd, 'memory.md'), 'utf8'),
    ])
    for (const body of ['长期正文甲：用户默认使用简体中文。', '工作区正文甲：测试命令是 npm test。']) {
      assert.ok(!prompt.includes(body), 'memory bodies must never enter the main model context')
    }
    assert.ok(!prompt.includes(index.trim()))
    assert.ok(!prompt.includes(detail.trim()))
    assert.ok(!prompt.includes(workspaceMemory.trim()))

    const registered = []
    const disposer = registerMemoryPrompt({ systemPrompt: { section(section) { registered.push(section); return () => {} } } })
    assert.equal(typeof disposer, 'function')
    assert.equal(registered.length, 1)
    assert.equal(registered[0].name, 'memory:paths')
    assert.equal(registered[0].order, 2401)
    assert.equal(registered[0].interpolate, false)
    assert.equal(registered[0].text, prompt)
    assert.ok(registered[0].retirement.length > 0)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('memory_read_index returns the long-term summary index only and workspace index prefix only', async () => {
  const { root, store, tools, exec } = await seeded()
  try {
    const long = await tools.memory_read_index.execute({ scope: 'long_term' }, exec)
    assert.deepEqual(Object.keys(long).sort(), ['exists', 'index', 'path', 'scope'])
    assert.equal(long.exists, true)
    assert.ok(long.index.includes('[preferences.md](preferences.md)'))
    assert.ok(long.index.includes('[knowledge.md](knowledge.md)'))
    assert.ok(long.index.includes('默认中文'))
    assert.ok(!long.index.includes('长期正文甲'))
    assert.ok(!long.index.includes('长期正文丙'))

    const workspace = await tools.memory_read_index.execute({ scope: 'workspace' }, exec)
    assert.equal(workspace.scope, 'workspace')
    assert.equal(workspace.path, path.join(exec.agent.session.header.cwd, 'memory.md'))
    assert.ok(workspace.index.includes('记忆检索目录'))
    assert.ok(workspace.index.includes('[W01 · 测试命令](#w01)'))
    assert.ok(workspace.index.includes('[W02 · 构建命令](#w02)'))
    assert.ok(!workspace.index.includes('工作区正文甲'))
    assert.ok(!workspace.index.includes('<a id='))
    assert.ok(!workspace.index.includes('## W01'))

    const rendered = tools.memory_read_index.output.render({ scope: 'long_term' }, long)
    assert.equal(rendered.length, 1)
    assert.equal(rendered[0].type, 'text')
    assert.ok(rendered[0].text.includes('长期记忆汇总索引'))
    assert.ok(rendered[0].text.includes('[preferences.md]'))
    assert.ok(!rendered[0].text.includes('长期正文甲'))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('missing memory returns an explicit empty index and never creates files', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-memory-empty-'))
  try {
    const cwd = path.join(root, 'workspace')
    const memoryDir = path.join(root, 'home', '.dsh', 'memory')
    const { mkdir, stat } = await import('node:fs/promises')
    await mkdir(cwd)
    const store = new MemoryStore({ memoryDir })
    const ctx = { get: () => ({ get: () => cwd }) }
    const tools = Object.fromEntries(createMemoryTools(ctx, store).map(tool => [tool.name, tool]))
    const exec = { agent: { session: { header: { cwd } } } }
    for (const scope of ['long_term', 'workspace']) {
      const value = await tools.memory_read_index.execute({ scope }, exec)
      assert.equal(value.exists, false)
      assert.equal(value.index, '')
      const rendered = tools.memory_read_index.output.render({ scope }, value)[0].text
      assert.match(rendered, /尚未建立/)
    }
    await assert.rejects(stat(memoryDir), error => error.code === 'ENOENT')
    await assert.rejects(stat(path.join(cwd, 'memory.md')), error => error.code === 'ENOENT')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('memory_read_toc returns only the directory at the top of a selected long-term file', async () => {
  const { root, tools } = await seeded()
  try {
    const toc = await tools.memory_read_toc.execute({ file: 'preferences.md' }, {})
    assert.deepEqual(Object.keys(toc).sort(), ['file', 'scope', 'sections', 'title'])
    assert.equal(toc.file, 'preferences.md')
    assert.deepEqual(toc.sections, [
      { id: 'S01', title: '默认中文', summary: '沟通语言' },
      { id: 'S02', title: '回答简洁', summary: '输出风格' },
    ])
    assert.ok(!JSON.stringify(toc).includes('长期正文甲'))
    assert.ok(!JSON.stringify(toc).includes('长期正文乙'))
    const rendered = tools.memory_read_toc.output.render({}, toc)[0].text
    assert.ok(rendered.includes('S01 · 默认中文 — 沟通语言'))
    assert.ok(!rendered.includes('长期正文甲'))
    const other = await tools.memory_read_toc.execute({ file: 'knowledge.md' }, {})
    assert.deepEqual(other.sections.map(section => section.id), ['S01'])
    await assert.rejects(tools.memory_read_toc.execute({ file: 'memory.md' }, {}), /汇总索引/)
    await assert.rejects(tools.memory_read_toc.execute({ file: 'missing.md' }, {}), /不存在/)
    await assert.rejects(tools.memory_read_toc.execute({ file: '../outside.md' }, {}), /不能包含路径/)
    await assert.rejects(tools.memory_read_toc.execute({}, {}), /缺少必需参数：file/)
    await assert.rejects(tools.memory_read_toc.execute({ file: 'preferences.md', scope: 'workspace' }, {}), /不支持的参数/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('memory_read_section returns exactly the requested section, never adjacent sections', async () => {
  const { root, tools, exec } = await seeded()
  try {
    const first = await tools.memory_read_section.execute({ scope: 'long_term', file: 'preferences.md', section: 'S01' }, exec)
    assert.deepEqual(first, {
      scope: 'long_term', source: 'preferences.md', id: 'S01', title: '默认中文', summary: '沟通语言', content: '长期正文甲：用户默认使用简体中文。',
    })
    assert.ok(!JSON.stringify(first).includes('长期正文乙'))
    assert.ok(!JSON.stringify(first).includes('长期正文丙'))
    const lower = await tools.memory_read_section.execute({ scope: 'long_term', file: 'preferences.md', section: 's02' }, exec)
    assert.equal(lower.id, 'S02')
    assert.equal(lower.content, '长期正文乙：用户要求回答简洁。')
    const rendered = tools.memory_read_section.output.render({}, lower)[0].text
    assert.ok(rendered.includes('[长期记忆] preferences.md · S02 · 回答简洁'))
    assert.ok(rendered.includes('长期正文乙'))
    assert.ok(!rendered.includes('长期正文甲'))
    await assert.rejects(tools.memory_read_section.execute({ scope: 'long_term', section: 'S01' }, exec), /缺少必需参数：file/)
    await assert.rejects(tools.memory_read_section.execute({ scope: 'long_term', file: 'preferences.md', section: 'S99' }, exec), /找不到章节/)
    await assert.rejects(tools.memory_read_section.execute({ scope: 'long_term', file: 'preferences.md', section: 'W01' }, exec), /章节 ID/)
    await assert.rejects(tools.memory_read_section.execute({ scope: 'other', section: 'S01' }, exec), /scope 必须是/)
    await assert.rejects(tools.memory_read_section.execute({ scope: 'long_term', file: '', section: 'S01' }, exec), /非空字符串/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('workspace memory_read_section reads a Wxx section from the session workspace only', async () => {
  const { root, tools, exec } = await seeded()
  try {
    const first = await tools.memory_read_section.execute({ scope: 'workspace', section: 'W01' }, exec)
    assert.equal(first.id, 'W01')
    assert.equal(first.title, '测试命令')
    assert.equal(first.summary, '使用 npm test')
    assert.equal(first.content, '工作区正文甲：测试命令是 npm test。')
    assert.equal(first.source, path.join(exec.agent.session.header.cwd, 'memory.md'))
    assert.ok(!JSON.stringify(first).includes('工作区正文乙'))
    const second = await tools.memory_read_section.execute({ scope: 'workspace', section: 'w02' }, exec)
    assert.equal(second.id, 'W02')
    assert.equal(second.content, '工作区正文乙：构建命令是 npm run build。')
    await assert.rejects(tools.memory_read_section.execute({ scope: 'workspace', section: 'W01', file: 'preferences.md' }, exec), /不要传 file/)
    await assert.rejects(tools.memory_read_section.execute({ scope: 'workspace', section: 'W99' }, exec), /找不到章节/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('workspace root resolves from the live working-directory service before the header', () => {
  const headerSession = { id: 's', header: { cwd: 'C:\\original' } }
  const changedCtx = { get(name) { return name === 'workingDirectory' ? { get: session => session.id === 's' ? 'C:\\changed' : undefined } : undefined } }
  assert.equal(resolveWorkspaceRoot(changedCtx, headerSession), 'C:\\changed')
  assert.equal(resolveWorkspaceRoot({ get() { throw new Error('no service') } }, headerSession), 'C:\\original')
  assert.throws(() => resolveWorkspaceRoot({}, { id: 's', header: {} }), /没有可用的工作区根目录/)
  assert.throws(() => resolveWorkspaceRoot({}, undefined), /只能在会话中调用/)
})

test('tool definitions have model-facing raw schemas and read-only independent host mode', async () => {
  const { root, tools } = await seeded()
  try {
    assert.deepEqual(Object.keys(tools).sort(), ['memory_read_index', 'memory_read_section', 'memory_read_toc'])
    for (const tool of Object.values(tools)) {
      assert.equal(tool.host, 'independent')
      assert.equal(tool.parameters.type, 'object')
      assert.equal(tool.parameters.additionalProperties, false)
      assert.ok(tool.description.length > 30)
      assert.equal(tool.output.schema.type, 'object')
      assert.equal(tool.output.schema.additionalProperties, false)
      assert.equal(typeof tool.output.render, 'function')
      assert.equal(typeof tool.execute, 'function')
      assert.equal(tool.guidance, undefined, 'tool guidance follows schema rather than duplicating prompt text')
    }
    assert.deepEqual(tools.memory_read_index.parameters.required, ['scope'])
    assert.deepEqual(tools.memory_read_index.parameters.properties.scope.enum, ['long_term', 'workspace'])
    assert.deepEqual(tools.memory_read_toc.parameters.required, ['file'])
    assert.deepEqual(tools.memory_read_section.parameters.required, ['scope', 'section'])
    assert.deepEqual(tools.memory_read_section.output.schema.required, ['scope', 'source', 'id', 'title', 'summary', 'content'])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
