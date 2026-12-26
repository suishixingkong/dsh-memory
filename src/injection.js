/**
 * Read-only projection of memory-file header indexes into the main model's
 * system prompt. Only index entries (section IDs, titles, summaries) ever
 * enter the prompt; section bodies must still be fetched explicitly through
 * `memory_read_section`. Reading is synchronous because prompt assembly's
 * section providers are synchronous; files stay untouched on every error.
 */
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { CATEGORIES, parseLongTermFile, parseWorkspaceMemory } from './markdown.js'

const CATEGORY_IDS = CATEGORIES.map(category => category.id)

function readOptionalText(file) {
  try {
    return readFileSync(file, 'utf8')
  } catch {
    // Missing, unreadable or malformed memory must never break prompt assembly.
    return undefined
  }
}

function indexLine(section) {
  return `- ${section.id} · ${section.title}${section.summary ? ` — ${section.summary}` : ''}`
}

function collectGroups({ memoryDir, cwd, injectScope, injectCategories }) {
  const groups = []
  if ((injectScope === 'workspace' || injectScope === 'both') && typeof cwd === 'string' && cwd.length > 0) {
    const raw = readOptionalText(path.join(cwd, 'memory.md'))
    if (raw !== undefined) {
      const parsed = parseWorkspaceMemory(raw)
      if (parsed.sections.length > 0) {
        groups.push({
          scope: 'workspace',
          file: 'memory.md',
          heading: '### Workspace memory index · memory.md',
          lines: parsed.sections.map(section => ({ id: section.id, title: section.title, line: indexLine(section) })),
        })
      }
    }
  }
  if (injectScope === 'long_term' || injectScope === 'both') {
    const selected = new Set(injectCategories)
    for (const category of CATEGORIES) {
      if (!selected.has(category.id)) continue
      const raw = readOptionalText(path.join(memoryDir, category.file))
      if (raw === undefined) continue
      const parsed = parseLongTermFile(raw, category.file)
      if (parsed.sections.length > 0) {
        groups.push({
          scope: 'long_term',
          file: category.file,
          category: category.id,
          heading: `### Long-term memory index · ${category.file} · ${category.label}`,
          lines: parsed.sections.map(section => ({ id: section.id, title: section.title, line: indexLine(section) })),
        })
      }
    }
  }
  return groups
}

/**
 * Build the injected index section. Only header-index lines are emitted:
 * no `section.content` value is read or included. `body` is strictly bounded
 * by `injectMaxChars` (JavaScript string length, matching the plugin's other
 * character budgets). Candidate index entries are offered round-robin across
 * available groups (workspace, preferences, profile, knowledge, projects,
 * other), so a long workspace index cannot starve all long-term categories.
 * Entries that do not fit are omitted whole; index lines are never truncated.
 *
 * @param {{ memoryDir: string, cwd?: string, injectScope?: string, injectCategories?: string[], injectMaxChars?: number }} options
 */
export function buildInjectionContext({
  memoryDir,
  cwd,
  injectScope = 'both',
  injectCategories = CATEGORY_IDS,
  injectMaxChars = 6000,
} = {}) {
  const budget = Number.isFinite(injectMaxChars) ? Math.max(0, Math.floor(injectMaxChars)) : 0
  const groups = budget > 0
    ? collectGroups({ memoryDir, cwd, injectScope, injectCategories: Array.isArray(injectCategories) ? injectCategories : [] })
    : []
  const selected = groups.map(() => [])
  const started = []
  let used = 0
  let omitted = 0
  let totalEntries = 0
  let maxLines = 0
  for (const group of groups) {
    totalEntries += group.lines.length
    maxLines = Math.max(maxLines, group.lines.length)
  }
  for (let round = 0; round < maxLines; round++) {
    for (let index = 0; index < groups.length; index++) {
      const group = groups[index]
      const candidate = group.lines[round]
      if (candidate === undefined) continue
      const first = selected[index].length === 0
      const overhead = first ? (started.length > 0 ? 2 : 0) + group.heading.length + 1 : 1
      const cost = overhead + candidate.line.length
      if (used + cost <= budget) {
        if (first) started.push(index)
        selected[index].push(candidate)
        used += cost
      } else {
        omitted++
      }
    }
  }
  const included = []
  const blocks = []
  for (let index = 0; index < groups.length; index++) {
    if (selected[index].length === 0) continue
    const group = groups[index]
    for (const item of selected[index]) {
      included.push({ scope: group.scope, file: group.file, id: item.id, title: item.title, truncated: false })
    }
    blocks.push(`${group.heading}\n${selected[index].map(item => item.line).join('\n')}`)
  }
  const body = blocks.join('\n\n')
  if (included.length === 0) {
    return { text: '', body: '', included, omitted: totalEntries, truncated: false, totalEntries, maxChars: budget }
  }
  const header = [
    '## Injected memory indexes (dsh-memory)',
    'The dsh-memory plugin loaded only the opening indexes and tables of contents of stored memory files into this prompt. Entries below contain section IDs, titles and short summaries — not section bodies. Before relying on or applying a stored preference, requirement, decision or workspace convention, call `memory_read_section` to read the corresponding body: use scope `workspace` and the Wxx ID for workspace entries, or scope `long_term`, the file name shown in the group heading and the Sxx ID for long-term entries. Do not assume details that appear only in a summary or follow a rule you have not read. If no entry is relevant, proceed normally without inventing memory.',
  ].join('\n')
  const parts = [header, body]
  if (omitted > 0) {
    parts.push(`_Injected indexes were limited to ${budget} characters; ${omitted} further index ${omitted === 1 ? 'entry was' : 'entries were'} not injected. Use memory_read_index → memory_read_toc → memory_read_section to inspect omitted memory._`)
  }
  return {
    text: parts.join('\n\n'),
    body,
    included,
    omitted,
    truncated: false,
    totalEntries,
    maxChars: budget,
  }
}
