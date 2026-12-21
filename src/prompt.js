/** The only text contributed to the main model's system prompt. No memory body enters it. */
export function memoryPromptText() {
  return [
    '## Memory files',
    'Two memory stores are available, but their contents are not included in context. They are memory files to consult on demand when earlier preferences, decisions, facts, or workspace conventions could help:',
    '- Long-term memory: `~/.dsh/memory/memory.md` is the summary index of the long-term detail files under `~/.dsh/memory/`. Use `memory_read_index` with scope `long_term` to read it, choose a detail file, use `memory_read_toc` to read that file\'s opening section index, then use `memory_read_section` with only the relevant section ID and file name.',
    '- Workspace memory: `memory.md` in the current workspace root stores workspace-specific memories. Its opening section is the retrieval index. Use `memory_read_index` with scope `workspace`, choose a section, then use `memory_read_section` with only that section ID.',
    'Read only the sections needed for the task. Do not claim to remember a fact before reading its section; if the relevant file or section is absent, proceed without inventing memory.',
  ].join('\n')
}

/** Register one short, literal section; never reads or injects either index file. */
export function registerMemoryPrompt(ctx) {
  return ctx.systemPrompt.section({
    name: 'memory:paths',
    order: 2401,
    text: memoryPromptText(),
    interpolate: false,
    retirement: 'The memory files are no longer available to this session.',
  })
}
