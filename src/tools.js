/**
 * Staged, read-only recall tools. Each call returns only the index, a file's
 * table of contents, or one requested section — never a whole detail file.
 */

const SCOPE_DESCRIPTION = 'Memory store: "long_term" for ~/.dsh/memory, "workspace" for memory.md at the current workspace root.'

function plainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function validateArgs(args, allowed, required) {
  if (!plainObject(args)) throw new Error('arguments 必须是对象')
  for (const key of Object.keys(args)) {
    if (!allowed.includes(key)) throw new Error(`不支持的参数：${key}`)
  }
  for (const key of required) {
    if (!Object.hasOwn(args, key)) throw new Error(`缺少必需参数：${key}`)
  }
}

function nonEmptyString(value, name) {
  if (typeof value !== 'string' || value.trim().length === 0) throw new Error(`${name} 必须是非空字符串`)
  return value.trim()
}

/** Resolve the current workspace root from the live session, preserving changed-directory semantics. */
export function resolveWorkspaceRoot(ctx, session) {
  if (session === undefined) throw new Error('该记忆工具只能在会话中调用')
  let workingDirectory
  try {
    workingDirectory = ctx.get?.('workingDirectory') ?? ctx.workingDirectory
  } catch {
    workingDirectory = undefined
  }
  if (workingDirectory !== undefined && typeof workingDirectory.get === 'function') {
    try {
      const current = workingDirectory.get(session)
      if (typeof current === 'string' && current.length > 0) return current
    } catch {
      // Fall back to the durable session directory below.
    }
  }
  const fromHeader = session.header?.cwd
  if (typeof fromHeader === 'string' && fromHeader.length > 0) return fromHeader
  throw new Error('当前会话没有可用的工作区根目录')
}

function text(content) {
  return [{ type: 'text', text: content }]
}

function renderIndex(_args, value) {
  const label = value.scope === 'long_term' ? '长期记忆汇总索引' : '工作区记忆检索索引'
  if (!value.exists) {
    return text(`${label}（${value.path}）\n\n尚未建立；没有可用的记忆。不要虚构索引内容。`)
  }
  return text(`${label}（${value.path}）\n\n${value.index}\n\n下一步：长期记忆先用 memory_read_toc 读取选定文件开头的目录；工作区记忆从上方目录选择 Wxx 章节后调用 memory_read_section。`)
}

function renderToc(_args, value) {
  const lines = value.sections.length > 0
    ? value.sections.map(section => `${section.id} · ${section.title} — ${section.summary}`)
    : ['（该文件没有可识别的章节目录）']
  return text(`长期记忆文件目录：${value.file} — ${value.title}\n\n${lines.join('\n')}\n\n下一步：只选择所需章节 ID 调用 memory_read_section。`)
}

function renderSection(_args, value) {
  const label = value.scope === 'long_term' ? '长期记忆' : '工作区记忆'
  return text(`[${label}] ${value.source} · ${value.id} · ${value.title}\n概要：${value.summary || '（无）'}\n\n${value.content}`)
}

function makeIndexTool(store, ctx) {
  const scope = { type: 'string', enum: ['long_term', 'workspace'], description: SCOPE_DESCRIPTION }
  return {
    name: 'memory_read_index',
    description: 'Read only a memory retrieval index. Use scope "long_term" for ~/.dsh/memory/memory.md, which summarizes every long-term detail file; use scope "workspace" for only the opening retrieval index of memory.md in the current workspace root. Detailed memory bodies are never returned here. Start memory recall with this tool.',
    host: 'independent',
    parameters: {
      type: 'object',
      properties: { scope },
      required: ['scope'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          scope: { type: 'string', enum: ['long_term', 'workspace'] },
          path: { type: 'string' },
          exists: { type: 'boolean' },
          index: { type: 'string' },
        },
        required: ['scope', 'path', 'exists', 'index'],
        additionalProperties: false,
      },
      render: renderIndex,
    },
    async execute(args, exec) {
      validateArgs(args, ['scope'], ['scope'])
      if (args.scope === 'long_term') return store.readLongTermIndex()
      if (args.scope === 'workspace') return store.readWorkspaceIndex(resolveWorkspaceRoot(ctx, exec?.agent?.session))
      throw new Error('scope 必须是 "long_term" 或 "workspace"')
    },
  }
}

function makeTocTool(store) {
  return {
    name: 'memory_read_toc',
    description: 'Read only the table of contents at the top of one long-term memory detail file. First locate the detail file with memory_read_index(scope="long_term"); pass its exact file name here before selecting a section. Workspace memory already exposes its TOC through memory_read_index(scope="workspace").',
    host: 'independent',
    parameters: {
      type: 'object',
      properties: {
        file: {
          type: 'string',
          description: 'Exact long-term detail file name from the summary index, for example preferences.md. Not a path to the summary memory.md file.',
        },
      },
      required: ['file'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          scope: { type: 'string', enum: ['long_term'] },
          file: { type: 'string' },
          title: { type: 'string' },
          sections: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string' },
                title: { type: 'string' },
                summary: { type: 'string' },
              },
              required: ['id', 'title', 'summary'],
              additionalProperties: false,
            },
          },
        },
        required: ['scope', 'file', 'title', 'sections'],
        additionalProperties: false,
      },
      render: renderToc,
    },
    async execute(args) {
      validateArgs(args, ['file'], ['file'])
      return store.readLongTermToc(nonEmptyString(args.file, 'file'))
    },
  }
}

function makeSectionTool(store, ctx) {
  return {
    name: 'memory_read_section',
    description: 'Read exactly one memory section by its stable section ID, returning only that section\'s title, summary, and body. For scope "long_term", supply file (the detail file name from the long-term index) and an Sxx section ID from memory_read_toc. For scope "workspace", supply a Wxx section ID from memory_read_index(scope="workspace") and omit file. Never returns adjacent sections or a full detail file.',
    host: 'independent',
    parameters: {
      type: 'object',
      properties: {
        scope: { type: 'string', enum: ['long_term', 'workspace'], description: SCOPE_DESCRIPTION },
        section: {
          type: 'string',
          description: 'Stable section ID from the relevant TOC: Sxx for long_term, Wxx for workspace.',
        },
        file: {
          type: 'string',
          description: 'Required only for long_term: exact detail file name such as preferences.md. Omit for workspace memory.',
        },
      },
      required: ['scope', 'section'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          scope: { type: 'string', enum: ['long_term', 'workspace'] },
          source: { type: 'string' },
          id: { type: 'string' },
          title: { type: 'string' },
          summary: { type: 'string' },
          content: { type: 'string' },
        },
        required: ['scope', 'source', 'id', 'title', 'summary', 'content'],
        additionalProperties: false,
      },
      render: renderSection,
    },
    async execute(args, exec) {
      validateArgs(args, ['scope', 'section', 'file'], ['scope', 'section'])
      const section = nonEmptyString(args.section, 'section')
      if (args.scope === 'long_term') {
        if (args.file === undefined) throw new Error('缺少必需参数：file')
        const file = nonEmptyString(args.file, 'file')
        const found = await store.readLongTermSection(file, section)
        return {
          scope: 'long_term', source: found.file, id: found.id, title: found.title, summary: found.summary, content: found.content,
        }
      }
      if (args.scope === 'workspace') {
        if (args.file !== undefined) throw new Error('scope="workspace" 时不要传 file；章节位于当前工作区根目录的 memory.md')
        const cwd = resolveWorkspaceRoot(ctx, exec?.agent?.session)
        const found = await store.readWorkspaceSection(cwd, section)
        return {
          scope: 'workspace', source: found.path, id: found.id, title: found.title, summary: found.summary, content: found.content,
        }
      }
      throw new Error('scope 必须是 "long_term" 或 "workspace"')
    },
  }
}

/** Build the three read-only tool definitions; exported directly for contract tests. */
export function createMemoryTools(ctx, store) {
  return [makeIndexTool(store, ctx), makeTocTool(store), makeSectionTool(store, ctx)]
}

/** Register the staged recall tools on the host tool service. */
export function registerMemoryTools(ctx, store) {
  return createMemoryTools(ctx, store).map(tool => ctx.tools.register(tool))
}
