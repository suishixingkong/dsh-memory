/** Browser entry for Harness's client module loader. React comes from the app. */
import { createElement } from 'react'
import { createMemorySettingsModel, fetchMemorySettings, MemorySettingsPanel } from './memory-settings'
import zh from '../locale/zh.json'
import en from '../locale/en.json'
import styles from './client.css'

export const inject = ['slots', 'locale']

/** Mount the configuration section contributed to Harness Settings. */
export function apply(ctx: any) {
  let view: ReturnType<typeof createMemorySettingsModel> | undefined
  ctx.effect(() => ctx.locale.register('settings.dshMemory', { zh: zh.settings, en: en.settings }), 'dsh-memory: UI dictionaries')
  const t = ctx.locale.bind('settings.dshMemory')
  const label = () => t('nav')
  ctx.effect(() => {
    const style = document.createElement('style')
    style.dataset.dshMemory = 'settings'
    style.textContent = styles
    document.head.append(style)
    return () => style.remove()
  }, 'dsh-memory: UI styles')
  ctx.effect(() => () => { view?.stop(); view = undefined }, 'dsh-memory: UI controller')
  ctx.slots.inject('settings.section', () => {
    view?.stop()
    const api = fetchMemorySettings()
    view = createMemorySettingsModel(api)
    const disposeModel = view.start()
    const off = ctx.slots.register({
      name: 'settings.section', id: 'dsh-memory', order: 80,
      label, locale: 'settings.dshMemory',
      inject: () => ({ model: view, api, t }),
    }, MemorySettingsPanel)
    return () => { off(); disposeModel(); view = undefined }
  })
}
