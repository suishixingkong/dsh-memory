/**
 * dsh-memory host plugin.
 *
 * - Registers configurable memory-recall guidance and, in inject/hybrid mode,
 *   a bounded dynamic system-prompt section containing memory header indexes
 *   only; section bodies still require explicit memory_read_section calls.
 * - Registers three read-only staged recall tools.
 * - On every committed turn/end, queues an auxiliary LLM extraction for
 *   durable non-duplicate long-term and workspace memories.
 */

import { resolveConfig } from './src/config.js'
import { MemoryPipeline, TurnCollector, resolveRoute } from './src/extract.js'
import { MemoryStore } from './src/store.js'
import { registerMemoryPrompt } from './src/prompt.js'
import { registerMemoryTools, resolveWorkspaceRoot } from './src/tools.js'
import { registerSettingsRoute } from './src/settings-route.js'

export const name = 'dsh-memory'
export const inject = ['tools', 'systemPrompt', 'llm']

/**
 * Build the runtime against a Cordis-compatible context. Exported so tests can
 * exercise event wiring without loading the whole Harness.
 */
export function createMemoryRuntime(ctx, configInput = {}, { logger = console } = {}) {
  const config = resolveConfig(configInput)
  const store = new MemoryStore({ memoryDir: config.memoryDir })
  const collector = new TurnCollector({ userSourceKinds: config.userSourceKinds })
  const pipeline = new MemoryPipeline({ store, llm: ctx.llm, config, logger })
  registerSettingsRoute(ctx, configInput, logger)
  registerMemoryPrompt(ctx, config, store)
  registerMemoryTools(ctx, store)

  ctx.effect(() => () => {
    pipeline.dispose()
    collector.clear()
  })

  ctx.on('session/disposed', (session) => {
    collector.forget(session?.id)
  })

  ctx.on('session/event', (session, event) => {
    try {
      const job = collector.onEvent(session, event)
      if (job === undefined) return
      job.cwd = resolveWorkspaceRoot(ctx, session)
      let agent
      try {
        agent = ctx.get?.('agents')?.get?.(session.id)
      } catch {
        agent = undefined
      }
      job.route = resolveRoute(config, session, agent)
      if (job.route === undefined) {
        logger.warn?.(`[dsh-memory] session=${job.sessionId} turn=${job.turn} 无法确定模型路由，跳过记忆抽取`)
        return
      }
      pipeline.enqueue(job)
    } catch (error) {
      logger.warn?.(`[dsh-memory] 处理会话事件失败：${error?.message ?? String(error)}`)
    }
  })

  return { config, store, collector, pipeline }
}

/** Cordis plugin entry. */
export function apply(ctx, configInput = {}) {
  createMemoryRuntime(ctx, configInput)
}
