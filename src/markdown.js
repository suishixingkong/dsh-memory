/**
 * Markdown format for dsh-memory. The format is intentionally small and
 * deterministic: stable anchor IDs make every section addressable without
 * reading or injecting neighbouring sections.
 */

export const LONG_TERM_INDEX_FILE = 'memory.md'
export const WORKSPACE_MEMORY_FILE = 'memory.md'
export const LONG_TERM_INDEX_MARKER = '<!-- dsh-memory:long-term-index:v1 -->'
export const LONG_TERM_FILE_MARKER_PREFIX = '<!-- dsh-memory:long-term-file:v1'
export const WORKSPACE_MARKER = '<!-- dsh-memory:workspace-file:v1 -->'

/** Long-term information types; one durable Markdown file per type. */
export const CATEGORIES = Object.freeze([
  Object.freeze({
    id: 'preferences',
    file: 'preferences.md',
    label: '用户偏好与协作',
    description: '稳定的偏好、沟通风格、输出格式与协作约定',
  }),
  Object.freeze({
    id: 'profile',
    file: 'profile.md',
    label: '用户身份与背景',
    description: '用户身份、角色、背景、长期目标及稳定个人事实',
  }),
  Object.freeze({
    id: 'knowledge',
    file: 'knowledge.md',
    label: '可复用知识与经验',
    description: '可跨任务复用的技术、领域知识、工具事实与经验教训',
  }),
  Object.freeze({
    id: 'projects',
    file: 'projects.md',
    label: '长期项目与关系',
    description: '跨工作区的项目、人物、组织、长期目标及重要关系',
  }),
  Object.freeze({
    id: 'other',
    file: 'other.md',
    label: '其它长期信息',
    description: '确实不属于其它类别的长期有用信息',
  }),
])

export const CATEGORY_BY_ID = new Map(CATEGORIES.map(category => [category.id, category]))
export const CATEGORY_BY_FILE = new Map(CATEGORIES.map(category => [category.file, category]))

const ANCHOR_LINE = /^<a id="([a-z][a-z0-9-]*)"><\/a>\s*$/
const TOC_LINE = /^-\s+\[([A-Z]\d+)\s*·\s*(.*?)\]\(#([a-z0-9-]+)\)\s+—\s*(.*)$/

function normalizedText(value) {
  return String(value ?? '').replace(/\r\n?/g, '\n').replace(/\u0000/g, '')
}

function clip(value, max) {
  return value.length <= max ? value : `${value.slice(0, Math.max(0, max - 1))}…`
}

/** Make one line safe for a Markdown link label or TOC summary. */
export function normalizeInline(value, max = 240) {
  const text = normalizedText(value)
    .replace(/\s+/g, ' ')
    .trim()
    .replaceAll('[', '［')
    .replaceAll(']', '］')
  return clip(text, max)
}

/** Keep model-authored detail from forging anchor lines in the generated file. */
export function sanitizeContent(value) {
  return normalizedText(value)
    .split('\n')
    .map(line => (/^\s*<a\s+id\s*=/i.test(line) ? line.replace('<', '&lt;') : line))
    .join('\n')
    .trim()
}

function renderTocLine(item, anchor) {
  return `- [${item.id} · ${normalizeInline(item.title, 100)}](#${anchor}) — ${normalizeInline(item.summary)}`
}

function renderItems(items) {
  return items.map((item) => {
    const anchor = item.id.toLowerCase()
    return [
      `<a id="${anchor}"></a>`,
      `## ${item.id} · ${normalizeInline(item.title, 100)}`,
      '',
      sanitizeContent(item.content),
    ].join('\n')
  }).join('\n\n')
}

/** Render the summary index that points at every detail file. */
export function renderLongTermIndex(files) {
  const rows = files.map(({ file, label, summary }) => {
    const safeLabel = normalizeInline(label, 80).replaceAll('|', '\\|')
    const safeSummary = normalizeInline(summary, 220).replaceAll('|', '\\|')
    return `| [${file}](${file}) | ${safeLabel} | ${safeSummary} |`
  })
  return [
    '# 长期记忆索引',
    '',
    '> 本文件只保存长期记忆详细文件的概要。先在此定位文件，再读取该文件开头的检索目录，最后只读取目标章节。',
    '',
    LONG_TERM_INDEX_MARKER,
    '',
    '| 记忆文件 | 类型 | 概要 |',
    '| --- | --- | --- |',
    ...(rows.length > 0 ? rows : ['| _（暂无）_ | — | 暂无长期记忆。 |']),
    '',
  ].join('\n')
}

/** Render one long-term detail file, whose opening is its own section index. */
export function renderLongTermFile(category, items) {
  const toc = items.length > 0 ? items.map(item => renderTocLine(item, item.id.toLowerCase())) : ['_本文件暂无记忆条目。_']
  return [
    `# 长期记忆 · ${category.label}`,
    '',
    `> ${category.description}。先读下方本文件检索目录，再只读取目标章节。`,
    '',
    `${LONG_TERM_FILE_MARKER_PREFIX} category=${category.id} -->`,
    '',
    '## 本文件检索目录',
    '',
    ...toc,
    '',
    ...(items.length > 0 ? [renderItems(items), ''] : []),
  ].join('\n')
}

/** Render workspace memory: index first, then sections in the same order. */
export function renderWorkspaceMemory(items) {
  const toc = items.length > 0 ? items.map(item => renderTocLine(item, item.id.toLowerCase())) : ['_本文件暂无记忆条目。_']
  return [
    '# 工作区记忆',
    '',
    '> 本文件只保存与当前工作区相关的长期有用信息。先读下方检索目录定位章节，再只读取目标章节。',
    '',
    WORKSPACE_MARKER,
    '',
    '## 记忆检索目录',
    '',
    ...toc,
    '',
    '---',
    '',
    ...(items.length > 0 ? [renderItems(items), ''] : []),
  ].join('\n')
}

/** Parse the retrieval index at the top of a workspace memory file. */
export function extractWorkspaceIndex(text) {
  const normalized = normalizedText(text)
  const firstAnchor = normalized.search(/^<a id="[a-z0-9-]+"><\/a>\s*$/m)
  let prefix = firstAnchor === -1 ? normalized : normalized.slice(0, firstAnchor)
  prefix = prefix.replace(/\n+---\s*$/, '')
  return prefix.trim()
}

/** Parse TOC entries that occur before the first section anchor. */
export function parseToc(text) {
  const lines = normalizedText(text).split('\n')
  const entries = []
  for (const line of lines) {
    if (ANCHOR_LINE.test(line)) break
    const match = TOC_LINE.exec(line.trim())
    if (match === null) continue
    entries.push({
      id: match[1].toUpperCase(),
      title: match[2].trim(),
      anchor: match[3].toLowerCase(),
      summary: match[4].trim(),
    })
  }
  return entries
}

/** Parse anchor-delimited sections from generated Markdown. */
export function parseSections(text) {
  const lines = normalizedText(text).split('\n')
  const anchors = []
  for (let index = 0; index < lines.length; index++) {
    const match = ANCHOR_LINE.exec(lines[index].trim())
    if (match !== null) anchors.push({ line: index, anchor: match[1].toLowerCase() })
  }
  const sections = []
  for (let position = 0; position < anchors.length; position++) {
    const current = anchors[position]
    const nextLine = anchors[position + 1]?.line ?? lines.length
    let headingLine = current.line + 1
    while (headingLine < nextLine && lines[headingLine].trim().length === 0) headingLine++
    const heading = /^#{2,3}\s+(.+?)\s*#*\s*$/.exec(lines[headingLine]?.trim() ?? '')
    if (heading === null) continue
    const labeled = /^([SW]\d+)\s*[·:：\-]\s*(.+)$/i.exec(heading[1].trim())
    const id = (labeled === null ? current.anchor : labeled[1]).toUpperCase()
    const title = (labeled === null ? heading[1] : labeled[2]).trim()
    sections.push({
      anchor: current.anchor,
      id,
      title,
      content: lines.slice(headingLine + 1, nextLine).join('\n').trim(),
    })
  }
  return sections
}

/** Parse a long-term detail file and join TOC summaries with section bodies. */
export function parseLongTermFile(text, file) {
  const normalized = normalizedText(text)
  const categoryMatch = /<!--\s*dsh-memory:long-term-file:v1\s+category=([a-z][a-z0-9-]*)\s*-->/.exec(normalized)
  const category = (categoryMatch === null ? undefined : CATEGORY_BY_ID.get(categoryMatch[1]))
    ?? CATEGORY_BY_FILE.get(file)
  const title = /^#\s+(.+)$/m.exec(normalized)?.[1]?.trim() ?? category?.label ?? file
  const toc = parseToc(normalized)
  const byAnchor = new Map(toc.map(entry => [entry.anchor, entry]))
  const sections = parseSections(normalized).map(section => ({
    ...section,
    summary: byAnchor.get(section.anchor)?.summary ?? '',
  }))
  return {
    file,
    categoryId: category?.id ?? null,
    label: category?.label ?? '自定义长期记忆',
    title,
    sections,
  }
}

/** Parse workspace memory, including its top index and detail sections. */
export function parseWorkspaceMemory(text) {
  const normalized = normalizedText(text)
  const toc = parseToc(normalized)
  const byAnchor = new Map(toc.map(entry => [entry.anchor, entry]))
  return {
    title: /^#\s+(.+)$/m.exec(normalized)?.[1]?.trim() ?? '工作区记忆',
    index: extractWorkspaceIndex(normalized),
    sections: parseSections(normalized).map(section => ({
      ...section,
      summary: byAnchor.get(section.anchor)?.summary ?? '',
    })),
  }
}

/** Normalize a model-supplied section ID, or return undefined when malformed. */
export function normalizeSectionId(value, prefix) {
  if (typeof value !== 'string') return undefined
  const match = new RegExp(`^${prefix}(\\d+)$`, 'i').exec(value.trim())
  if (match === null) return undefined
  return `${prefix}${match[1].padStart(2, '0')}`
}

/** Allocate the next monotonically increasing section ID for one file. */
export function nextItemId(items, prefix) {
  let maximum = 0
  for (const item of items) {
    const match = new RegExp(`^${prefix}(\\d+)$`, 'i').exec(String(item.id))
    if (match !== null) maximum = Math.max(maximum, Number(match[1]))
  }
  return `${prefix}${String(maximum + 1).padStart(2, '0')}`
}
