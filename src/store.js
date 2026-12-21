import { randomUUID } from 'node:crypto'
import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import {
  CATEGORIES,
  CATEGORY_BY_FILE,
  CATEGORY_BY_ID,
  LONG_TERM_INDEX_FILE,
  WORKSPACE_MARKER,
  WORKSPACE_MEMORY_FILE,
  extractWorkspaceIndex,
  nextItemId,
  normalizeInline,
  normalizeSectionId,
  parseLongTermFile,
  parseWorkspaceMemory,
  renderLongTermFile,
  renderLongTermIndex,
  renderWorkspaceMemory,
} from './markdown.js'

/** Throw when a non-generated memory file would be overwritten. */
export class MemoryFormatError extends Error {
  constructor(message) {
    super(message)
    this.name = 'MemoryFormatError'
    this.code = 'MEMORY_FORMAT_UNSUPPORTED'
  }
}

async function readOptional(file) {
  try {
    return await readFile(file, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return undefined
    throw error
  }
}

/** Atomic replace through a sibling temp file; readers never see partial Markdown. */
async function atomicWrite(file, text) {
  const directory = path.dirname(file)
  await mkdir(directory, { recursive: true })
  const temp = path.join(directory, `.${path.basename(file)}.${process.pid}.${randomUUID()}.tmp`)
  try {
    await writeFile(temp, text, 'utf8')
    await rename(temp, file)
  } catch (error) {
    await rm(temp, { force: true }).catch(() => {})
    throw error
  }
}

/** Canonical text for exact-duplicate detection; semantic dedupe is done by the extractor. */
export function normalizeFactText(value) {
  return String(value ?? '')
    .normalize('NFKC')
    .replace(/\r\n?/g, '\n')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .toLowerCase()
    .split('\n')
    .map(line => line.replace(/^\s*(?:[-*+]|\d+[.)])\s+/, ''))
    .join('\n')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[。；;，,、.!！?？]+$/u, '')
    .trim()
}

function cleanCandidate(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  if (typeof value.title !== 'string' || typeof value.content !== 'string') return undefined
  const title = normalizeInline(value.title, 100)
  const content = value.content.replace(/\r\n?/g, '\n').trim()
  if (title.length === 0 || content.length === 0) return undefined
  const summary = normalizeInline(value.summary ?? '', 240) || normalizeInline(content.replace(/\s+/g, ' '), 200)
  return { title, summary, content }
}

function categoryFor(value) {
  if (typeof value !== 'string') return CATEGORY_BY_ID.get('other')
  return CATEGORY_BY_ID.get(value.trim().toLowerCase()) ?? CATEGORY_BY_ID.get('other')
}

function summaryOfCategory(category, sections) {
  const titles = sections.map(section => section.title).filter(Boolean)
  const head = `${category.description}`
  if (titles.length === 0) return head
  const shown = titles.slice(0, 4).join('；')
  return normalizeInline(`${head}：${shown}${titles.length > 4 ? `；等 ${titles.length} 项` : ''}`, 220)
}

function summaryOfCustom(data) {
  if (data.sections.length > 0) {
    return normalizeInline(data.sections.slice(0, 4).map(section => section.summary || section.title).join('；'), 220)
  }
  const line = String(data.raw ?? '').split('\n')
    .map(item => item.trim())
    .find(item => item.length > 0 && !/^(?:#|<!--|>|---)/.test(item))
  return normalizeInline(line ?? '自定义长期记忆文件', 220)
}

function assertAppendable(existingText, marker, sections, label) {
  if (existingText === undefined || existingText.trim().length === 0) return
  if (sections.length === 0 && !existingText.includes(marker)) {
    throw new MemoryFormatError(`${label} 已存在但不是 dsh-memory 格式；为避免覆盖已有内容，未写入该文件`)
  }
}

/**
 * Durable Markdown store. All mutations share one lock, re-read existing files
 * inside it, reject duplicates, and only write when at least one item survives.
 */
export class MemoryStore {
  /** @param {{ memoryDir: string }} options absolute long-term memory directory. */
  constructor({ memoryDir }) {
    if (typeof memoryDir !== 'string' || memoryDir.length === 0) {
      throw new TypeError('MemoryStore requires memoryDir')
    }
    this.memoryDir = path.resolve(memoryDir)
    this._lock = Promise.resolve()
  }

  _withWriteLock(task) {
    const previous = this._lock
    let release
    const gate = new Promise(resolve => { release = resolve })
    this._lock = gate
    const result = previous.then(task)
    // The queue gate always resolves, so one failed write never poisons later writes.
    result.then(() => { release() }, () => { release() })
    return result
  }

  _indexPath() {
    return path.join(this.memoryDir, LONG_TERM_INDEX_FILE)
  }

  _workspacePath(cwd) {
    if (typeof cwd !== 'string' || cwd.length === 0 || !path.isAbsolute(cwd)) {
      throw new TypeError('dsh-memory: 工作区根目录必须是绝对路径')
    }
    return path.join(cwd, WORKSPACE_MEMORY_FILE)
  }

  _safeDetailFile(file) {
    if (typeof file !== 'string') throw new TypeError('file 必须是长期记忆索引中的文件名')
    const name = file.trim()
    if (name.length === 0 || path.basename(name) !== name || name.includes('/') || name.includes('\\')
        || !/^[A-Za-z0-9][A-Za-z0-9._-]*\.md$/i.test(name)) {
      throw new Error('file 必须是长期记忆索引中的 Markdown 文件名，不能包含路径')
    }
    if (name.toLowerCase() === LONG_TERM_INDEX_FILE) {
      throw new Error('memory.md 是长期记忆汇总索引，不是详细记忆文件')
    }
    return name
  }

  async _readLongTermFiles() {
    let entries
    try {
      entries = await readdir(this.memoryDir, { withFileTypes: true })
    } catch (error) {
      if (error?.code === 'ENOENT') return []
      throw error
    }
    const names = entries
      .filter(entry => entry.isFile() && /\.md$/i.test(entry.name) && entry.name.toLowerCase() !== LONG_TERM_INDEX_FILE)
      .map(entry => entry.name)
    const order = new Map(CATEGORIES.map((category, index) => [category.file, index]))
    names.sort((left, right) => {
      const a = order.get(left) ?? Number.MAX_SAFE_INTEGER
      const b = order.get(right) ?? Number.MAX_SAFE_INTEGER
      return a !== b ? a - b : left.localeCompare(right, 'en')
    })
    const files = []
    for (const file of names) {
      const raw = await readFile(path.join(this.memoryDir, file), 'utf8')
      const parsed = parseLongTermFile(raw, file)
      files.push({ ...parsed, raw })
    }
    return files
  }

  async _readWorkspace(cwd) {
    const file = this._workspacePath(cwd)
    const raw = await readOptional(file)
    if (raw === undefined) return { path: file, exists: false, raw: '', sections: [], index: '' }
    const parsed = parseWorkspaceMemory(raw)
    return { ...parsed, path: file, exists: true, raw }
  }

  /** Read the long-term summary index only; never creates a missing directory. */
  async readLongTermIndex() {
    const indexPath = this._indexPath()
    const raw = await readOptional(indexPath)
    return {
      scope: 'long_term',
      path: indexPath,
      exists: raw !== undefined,
      index: raw === undefined ? '' : raw.trim(),
    }
  }

  /** Read the top-of-file section index for one long-term detail file. */
  async readLongTermToc(file) {
    const name = this._safeDetailFile(file)
    const target = path.join(this.memoryDir, name)
    const raw = await readOptional(target)
    if (raw === undefined) {
      throw new Error(`长期记忆文件不存在：${name}。请先调用 memory_read_index（scope=long_term）确认文件名`)
    }
    const parsed = parseLongTermFile(raw, name)
    return {
      scope: 'long_term',
      file: name,
      title: parsed.title,
      sections: parsed.sections.map(({ id, title, summary }) => ({ id, title, summary })),
    }
  }

  /** Read one long-term section by its stable TOC ID. */
  async readLongTermSection(file, section) {
    const name = this._safeDetailFile(file)
    const id = normalizeSectionId(section, 'S')
    if (id === undefined) throw new Error('section 必须是长期记忆目录中的章节 ID，例如 S01')
    const target = path.join(this.memoryDir, name)
    const raw = await readOptional(target)
    if (raw === undefined) {
      throw new Error(`长期记忆文件不存在：${name}。请先调用 memory_read_index（scope=long_term）确认文件名`)
    }
    const parsed = parseLongTermFile(raw, name)
    const found = parsed.sections.find(item => item.id.toUpperCase() === id)
    if (found === undefined) {
      const available = parsed.sections.map(item => item.id).join(', ') || '（请先读取目录）'
      throw new Error(`在 ${name} 中找不到章节 ${id}；可用章节：${available}`)
    }
    return { scope: 'long_term', file: name, id: found.id, title: found.title, summary: found.summary, content: found.content }
  }

  /** Read only the index prefix of the workspace memory file. */
  async readWorkspaceIndex(cwd) {
    const workspace = await this._readWorkspace(cwd)
    return {
      scope: 'workspace',
      path: workspace.path,
      exists: workspace.exists,
      index: workspace.exists ? extractWorkspaceIndex(workspace.raw) : '',
    }
  }

  /** Read one workspace section by its stable TOC ID. */
  async readWorkspaceSection(cwd, section) {
    const id = normalizeSectionId(section, 'W')
    if (id === undefined) throw new Error('section 必须是工作区记忆目录中的章节 ID，例如 W01')
    const workspace = await this._readWorkspace(cwd)
    if (!workspace.exists) {
      throw new Error(`当前工作区还没有记忆文件：${workspace.path}`)
    }
    const found = workspace.sections.find(item => item.id.toUpperCase() === id)
    if (found === undefined) {
      const available = workspace.sections.map(item => item.id).join(', ') || '（请先读取索引）'
      throw new Error(`在工作区 memory.md 中找不到章节 ${id}；可用章节：${available}`)
    }
    return {
      scope: 'workspace',
      path: workspace.path,
      id: found.id,
      title: found.title,
      summary: found.summary,
      content: found.content,
    }
  }

  /** Snapshot used only as dedupe context for the auxiliary extractor, never injected into chat. */
  async loadForExtraction(cwd) {
    const files = await this._readLongTermFiles()
    const indexRaw = await readOptional(this._indexPath())
    const workspace = await this._readWorkspace(cwd)
    return {
      longTerm: {
        index: indexRaw?.trim() ?? '',
        files: files.map(({ file, label, sections }) => ({
          file,
          label,
          sections: sections.map(({ id, title, summary, content }) => ({ id, title, summary, content })),
        })),
      },
      workspace: {
        path: workspace.path,
        exists: workspace.exists,
        sections: workspace.sections.map(({ id, title, summary, content }) => ({ id, title, summary, content })),
      },
    }
  }

  /**
   * Persist validated extraction candidates. No file or directory is created
   * when there are no new, valid, non-duplicate items.
   *
   * @param {string} cwd current workspace root.
   * @param {{ longTerm?: unknown[], workspace?: unknown[] }} extraction candidates.
   */
  async applyExtracted(cwd, extraction) {
    return this._withWriteLock(async () => {
      this._workspacePath(cwd)
      const existingLongTerm = await this._readLongTermFiles()
      const workspace = await this._readWorkspace(cwd)
      const byFile = new Map(existingLongTerm.map(data => [data.file, data]))
      const seenLongTerm = new Set()
      for (const data of existingLongTerm) {
        for (const item of data.sections) seenLongTerm.add(normalizeFactText(item.content))
      }
      const seenWorkspace = new Set(workspace.sections.map(item => normalizeFactText(item.content)))
      const skipped = { invalid: 0, duplicates: 0 }

      const groups = new Map()
      const longTermInput = Array.isArray(extraction?.longTerm) ? extraction.longTerm : []
      for (const candidate of longTermInput) {
        const clean = cleanCandidate(candidate)
        if (clean === undefined) { skipped.invalid++; continue }
        const key = normalizeFactText(clean.content)
        if (key.length === 0 || seenLongTerm.has(key)) { skipped.duplicates++; continue }
        const category = categoryFor(candidate.category)
        seenLongTerm.add(key)
        const group = groups.get(category.id) ?? []
        group.push(clean)
        groups.set(category.id, group)
      }

      const longTermAccepted = []
      const pendingWrites = []
      for (const category of CATEGORIES) {
        const candidates = groups.get(category.id)
        if (candidates === undefined || candidates.length === 0) continue
        const existing = byFile.get(category.file)
        const priorItems = existing?.sections ?? []
        assertAppendable(existing?.raw, 'dsh-memory:long-term-file:v1', priorItems, path.join('~/.dsh/memory', category.file))
        const items = [...priorItems]
        for (const candidate of candidates) {
          const item = { id: nextItemId(items, 'S'), ...candidate }
          items.push(item)
          longTermAccepted.push({ file: category.file, id: item.id, title: item.title })
        }
        pendingWrites.push({
          file: path.join(this.memoryDir, category.file),
          text: renderLongTermFile(category, items),
        })
      }

      const workspaceCandidates = []
      const workspaceInput = Array.isArray(extraction?.workspace) ? extraction.workspace : []
      for (const candidate of workspaceInput) {
        const clean = cleanCandidate(candidate)
        if (clean === undefined) { skipped.invalid++; continue }
        const key = normalizeFactText(clean.content)
        if (key.length === 0 || seenWorkspace.has(key)) { skipped.duplicates++; continue }
        seenWorkspace.add(key)
        workspaceCandidates.push(clean)
      }
      assertAppendable(workspace.raw, WORKSPACE_MARKER, workspace.sections, workspace.path)
      const workspaceAccepted = []
      if (workspaceCandidates.length > 0) {
        const items = [...workspace.sections]
        for (const candidate of workspaceCandidates) {
          const item = { id: nextItemId(items, 'W'), ...candidate }
          items.push(item)
          workspaceAccepted.push({ id: item.id, title: item.title })
        }
        pendingWrites.push({ file: workspace.path, text: renderWorkspaceMemory(items) })
      }

      if (pendingWrites.length === 0) {
        return { changed: false, longTerm: [], workspace: [], skipped }
      }

      // All preflight checks passed; perform the atomic per-file replacements.
      for (const write of pendingWrites) await atomicWrite(write.file, write.text)

      if (longTermAccepted.length > 0) {
        const updated = await this._readLongTermFiles()
        const rows = updated.map((data) => {
          const category = CATEGORY_BY_FILE.get(data.file)
          if (category !== undefined) {
            return { file: data.file, label: category.label, summary: summaryOfCategory(category, data.sections) }
          }
          return { file: data.file, label: '自定义长期记忆', summary: summaryOfCustom(data) }
        })
        await atomicWrite(this._indexPath(), renderLongTermIndex(rows))
      }

      return {
        changed: true,
        longTerm: longTermAccepted,
        workspace: workspaceAccepted,
        skipped,
      }
    })
  }
}
