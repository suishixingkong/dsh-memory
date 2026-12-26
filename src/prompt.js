import { buildInjectionContext } from './injection.js'
import { INJECT_CATEGORIES } from './recall-options.js'
import { resolveWorkspaceRoot } from './tools.js'

const LONG_TERM_PATH = '- Long-term memory: `~/.dsh/memory/memory.md` is the summary index of the long-term detail files under `~/.dsh/memory/`. Use `memory_read_index` with scope `long_term` to read it, choose a detail file, use `memory_read_toc` to read that file\'s opening section index, then use `memory_read_section` with only the relevant section ID and file name.'
const WORKSPACE_PATH = '- Workspace memory: `memory.md` in the current workspace root stores workspace-specific memories. Its opening section is the retrieval index. Use `memory_read_index` with scope `workspace` to read it, choose a workspace section ID, then use `memory_read_section` with scope `workspace` and only that section ID.'

const PASSIVE_TEXT = [
  '## Memory files',
  'Two memory stores are available, but their contents are not included in context. They are memory files to consult on demand when earlier preferences, decisions, facts, or workspace conventions could help:',
  LONG_TERM_PATH,
  '- Workspace memory: `memory.md` in the current workspace root stores workspace-specific memories. Its opening section is the retrieval index. Use `memory_read_index` with scope `workspace` to read it, choose a section ID, then use `memory_read_section` with only that section ID.',
  'Read only the sections needed for the task. Do not claim to remember a fact before reading its section; if the relevant file or section is absent, proceed without inventing memory.',
].join('\n')

function proactiveText() {
  return [
    '## Memory files',
    'Stored memories are available and may contain user preferences, standing requirements, decisions, facts or workspace conventions that are not repeated in the current conversation. At the start of each user turn, before answering or using task tools, you MUST proactively check them:',
    '- Call `memory_read_index` with scope `long_term` for ~/.dsh/memory/memory.md, the summary index of long-term detail files. For a relevant detail file, call `memory_read_toc` then `memory_read_section` with only the relevant Sxx section.',
    '- Call `memory_read_index` with scope `workspace` for the opening index of `memory.md` in the current workspace root. For a relevant Wxx section, call `memory_read_section` with scope `workspace`.',
    '- Apply every relevant stored preference, requirement, decision or workspace convention to the current task. Do not ignore a stored requirement merely because the user did not restate it. If the indexes or relevant sections are absent or irrelevant, proceed normally without inventing memory.',
    'Read only the sections needed for the task. Do not claim to remember a fact before reading its section.',
  ].join('\n')
}

function indexInjectedText(proactive) {
  return [
    '## Memory files',
    proactive
      ? 'When stored memory indexes are available, the next section lists only their entries (section IDs, titles and short summaries), never section bodies. At the start of each user turn, you MUST proactively inspect those indexes for stored preferences, standing requirements, decisions, facts or workspace conventions relevant to the task. For every relevant entry, call `memory_read_section` to read its body before acting:'
      : 'When stored memory indexes are available, the next section lists only their entries (section IDs, titles and short summaries), never section bodies. They tell you what stored memory exists, but the body must be read before applying it. When the task could depend on stored preferences, requirements, decisions or workspace conventions, use these indexes and call `memory_read_section` before acting:',
    '- For a workspace Wxx entry, call `memory_read_section` with scope `workspace` and that section ID.',
    '- For a long-term Sxx entry, call `memory_read_section` with scope `long_term`, the file name shown in its group heading, and that section ID.',
    proactive
      ? 'For anything absent from the injected indexes or omitted by their budget, proactively use `memory_read_index` and `memory_read_toc` as well.'
      : 'Other stored memory not present in the injected index remains available via `memory_read_index` and `memory_read_toc`.',
    'Before applying any stored preference, requirement, decision or workspace convention, read its body with `memory_read_section`. Do not infer or obey details that appear only in a summary, and do not claim to remember a fact you have not read. If no index entry is relevant, proceed normally without inventing memory.',
  ].join('\n')
}

/**
 * Static instructions contributed under the `memory:paths` section name.
 * `passive` retains the legacy wording; `proactive` requires checking indexes
 * via tools; `inject` and `hybrid` explain that the dynamic `memory:injected`
 * section contains only header indexes, never bodies.
 */
export function memoryPromptText(recallMode = 'passive') {
  if (recallMode === 'proactive') return proactiveText()
  if (recallMode === 'inject') return indexInjectedText(false)
  if (recallMode === 'hybrid') return indexInjectedText(true)
  return PASSIVE_TEXT
}

/**
 * Register the static `memory:paths` instruction section and, for inject/hybrid
 * modes, a dynamic `memory:injected` section evaluated at each prompt assembly.
 * The dynamic provider reads current memory header indexes synchronously and
 * fails closed to an empty string, so missing/unreadable/malformed files
 * cannot break a turn. Section bodies are never injected.
 */
export function registerMemoryPrompt(ctx, config = {}, store) {
  const recallMode = config?.recallMode ?? 'passive'
  const disposers = [
    ctx.systemPrompt.section({
      name: 'memory:paths',
      order: 2401,
      text: memoryPromptText(recallMode),
      interpolate: false,
      retirement: 'The memory files are no longer available to this session.',
    }),
  ]
  if ((recallMode === 'inject' || recallMode === 'hybrid') && store) {
    const injectScope = config.injectScope ?? 'both'
    const injectCategories = [...(config.injectCategories ?? INJECT_CATEGORIES)]
    const injectMaxChars = config.injectMaxChars ?? 6000
    disposers.push(ctx.systemPrompt.section({
      name: 'memory:injected',
      order: 2402,
      interpolate: false,
      text: (assembleContext = {}) => {
        try {
          let cwd
          if (injectScope === 'workspace' || injectScope === 'both') {
            try { cwd = resolveWorkspaceRoot(ctx, assembleContext.session) } catch { cwd = undefined }
          }
          return buildInjectionContext({
            memoryDir: store.memoryDir,
            cwd,
            injectScope,
            injectCategories,
            injectMaxChars,
          }).text
        } catch {
          return ''
        }
      },
      retirement: 'Automatically injected memory indexes from dsh-memory are no longer available; use memory_read_index and memory_read_section to consult stored memory.',
    }))
  }
  return () => {
    for (const dispose of disposers.reverse()) {
      try { dispose?.() } catch { /* disposal is best-effort */ }
    }
  }
}
