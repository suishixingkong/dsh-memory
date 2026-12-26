/** React settings surface. This is compiled to the lazy browser module in client.js. */
import { useCallback, useEffect, useId, useRef, useState, useSyncExternalStore } from 'react'
import { FIELDS, FIELD_BY_KEY, GROUPS, SETTINGS_NS, SETTINGS_ROUTE, checkFields, draftFromConfig, draftFromValues, editPayload } from '../src/settings-fields.js'

export interface ApiResult { ok: boolean; status: number; value?: Record<string, unknown> }
export interface MemorySettingsApi {
  read(signal: AbortSignal): Promise<ApiResult>
  save(revision: string | number, fields: Record<string, unknown>, signal: AbortSignal): Promise<ApiResult>
}
export interface SettingsModel {
  getSnapshot(): Snapshot
  subscribe(listener: () => void): () => void
  update(key: string, raw: string): void
  setDraft(draft: Record<string, string>): void
  persist(save: MemorySettingsApi['save']): Promise<SaveOutcome>
  isDirty(): boolean
}
type Translate = (key: string, params?: Record<string, string | number>) => string
interface Snapshot { phase: 'loading' | 'ready' | 'unavailable' | 'error' | 'readonly'; base?: Record<string, unknown>; draft?: Record<string, string>; revision: string | number }
const initial: Snapshot = { phase: 'loading', revision: 0 }
const isRevision = (value: unknown): value is string | number =>
  typeof value === 'string' && value.length > 0 || typeof value === 'number' && Number.isFinite(value)
type SaveOutcome = 'saved' | 'invalid' | 'conflict' | 'readonly' | 'rejected' | 'save'

export function fetchMemorySettings(): MemorySettingsApi {
  const send = async (channel: string, action: string, extra: object, signal: AbortSignal): Promise<ApiResult> => {
    const response = await fetch(channel, {
      method: 'POST', credentials: 'same-origin', signal,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ns: SETTINGS_NS, action, ...extra }),
    })
    const result = await response.json().catch(() => undefined)
    const value = result?.ok === true && result.value && typeof result.value === 'object' ? result.value : undefined
    if (response.ok && (!value || result.ok !== true)) {
      return { ok: false, status: response.status }
    }
    return { ok: response.ok && result.ok === true, status: response.status, value }
  }
  return {
    // /api is the authenticated shared carrier. The plugin owns only this
    // dedicated exact route; it never intercepts dispatch for other plugins.
    read: signal => send(SETTINGS_ROUTE, 'read', {}, signal),
    save: (revision, fields, signal) => send(SETTINGS_ROUTE, 'save', { revision, fields }, signal),
  }
}

export function createMemorySettingsModel(api: MemorySettingsApi, changed: () => void = () => {}) {
  let snapshot = initial
  const listeners = new Set<() => void>()
  let pending: AbortController | undefined
  let mounted = false
  let dirty = false
  let seq = 0
  let latestExternal: Record<string, unknown> | undefined
  const publish = (next: Snapshot) => {
    snapshot = next
    for (const listener of [...listeners]) listener()
  }
  const observed = () => { changed(); return snapshot }
  const load = async () => {
    pending?.abort()
    const control = new AbortController()
    pending = control
    try {
      const response = await api.read(control.signal)
      if (!mounted || pending !== control) return
      if (!response.ok || response.value?.writable !== true) {
        latestExternal = response.value
        // A disabled/unmanaged row can still be inspected as read-only.
        const inherited = response.value && typeof response.value === 'object'
          ? response.value.inherited as Record<string, unknown> : undefined
        publish(inherited ? { phase: 'readonly', base: { writable: false, editable: false, inherited, raw: {}, values: {} }, draft: draftFromValues(inherited), revision: response.value?.revision ?? 0 } : { phase: 'unavailable', revision: 0 })
      } else {
        latestExternal = response.value
        dirty = false
        publish({ phase: 'ready', base: response.value, draft: draftFromFormat(response.value), revision: isRevision(response.value.revision) ? response.value.revision : 0 })
      }
    } catch {
      if (mounted && pending === control) publish({ phase: 'error', revision: 0 })
    }
  }
  return {
    getSnapshot: observed,
    subscribe(listener: () => void) {
      if (snapshot.phase === 'loading' && !listeners.size) { mounted = true; void load() }
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    start() {
      mounted = true
      if (snapshot.phase === 'loading' || snapshot.phase === 'error') void load()
      return () => { mounted = false; seq++; dirty = false; pending?.abort(); pending = undefined; snapshot = { phase: 'loading', revision: 0 }; listeners.clear() }
    },
    stop() {
      mounted = false; seq++; dirty = false; pending?.abort(); pending = undefined
      snapshot = { phase: 'loading', revision: 0 }; listeners.clear()
    },
    isDirty() { return dirty },
    update(key: string, raw: string) { if (snapshot.draft) { dirty = true; publish({ ...snapshot, draft: { ...snapshot.draft, [key]: raw } }) } },
    setDraft(draft: Partial<Record<string,string>>) { if (snapshot.draft) { if (Object.keys(draft).length && Object.keys(draft).every(k => draft[k] === snapshot.draft![k])) dirty = false; else dirty = true; publish({ ...snapshot, draft: { ...snapshot.draft, ...draft } }) } },
    async persist(save: (revision: string | number, fields: object, signal: AbortSignal) => Promise<ApiResult>): Promise<'saved'|'invalid'|'conflict'|'readonly'|'rejected'|'save'> {
      if (!mounted || !snapshot.base?.editable || !snapshot.draft) return 'readonly'
      let values: Record<string, unknown>
      try { values = checkFields(snapshot.draft) } catch { return 'invalid' }
      const payload = editPayload(snapshot.draft, snapshot.base)
      if (!payload.dirty && !dirty) {
        const changed = draftFromConfig(values)
        publish({ ...snapshot, draft: changed })
        return 'saved'
      }
      // A save is fenced by the revision read before it; don't abort it from
      // a refresh or unmount. The result is only accepted while this model is
      // still mounted and no newer save has superseded it.
      const control = new AbortController()
      pending = control
      const generation = ++seq
      const acceptFailedWrite = async () => {
        if (!mounted || pending !== control || seq !== generation) return
        const draft = snapshot.draft
        await load()
        if (mounted && snapshot.draft && draft) publish({ ...snapshot, draft: { ...snapshot.draft, ...draft } })
        dirty = true
      }
      try {
        const response = await save(snapshot.revision, payload.fields, control.signal)
        if (response.status === 400) return 'invalid'
        if (response.status === 409) { await acceptFailedWrite(); return 'conflict' }
        if (response.status === 403 || response.status === 404) { await acceptFailedWrite(); return 'readonly' }
        if (!response.ok) { await acceptFailedWrite(); return 'rejected' }
        if (!mounted || pending !== control || seq !== generation) return 'save'
        const next = response.value
        if (!next?.writable) { await acceptFailedWrite(); return 'readonly' }
        if (!isRevision(next.revision)) { await acceptFailedWrite(); return 'save' }
        // Take the Host's canonical values, not a prediction of normalization.
        latestExternal = next
        dirty = false
        pending = undefined
        publish({ phase: 'ready', base: next, draft: draftFromFormat(next), revision: next.revision })
        return 'saved'
      } catch { return 'save' }
    },
  }
}
export type MemorySettingsModel = ReturnType<typeof createMemorySettingsModel>

export function draftFromFormat(data: Record<string, unknown>): Record<string, string> {
  const values = data.values as Record<string, unknown> | undefined
  if (values && typeof data.inherited === 'string' && data.inherited.length > 0) {
    return draftFromConfig(values)
  }
  return draftFromConfig(values ?? {})
}

function controlsFor(field: typeof FIELDS[number]): { min?: number, max?: number, step?: number | string } {
  const specs: Partial<Record<string, string | number>> = { min: field.min, max: field.max }
  if (field.type === 'integer') specs.step = 1
  if (field.type === 'float') specs.step = 'any'
  return specs
}

export function MemorySettingsPanel({ model, api, t }: { model: SettingsModel; api: MemorySettingsApi; t: Translate }) {
  const state = useSyncExternalStore(model.subscribe, model.getSnapshot, model.getSnapshot)
  const [mode, setMode] = useState<'session'|'custom'>(() => state.draft?.provider ? 'custom' : 'session')
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<'saved'|'save'|'errorConnection'|'errorSave'|'errorConflict'|'errorReadonly'|'errorInvalid'|'errorHost'|null>(null)
  const [submitted, setSubmitted] = useState(false)
  const [live, setLive] = useState('')
  const [resetRaw, setResetRaw] = useState<{base: Record<string,string>, draft: Record<string,string>}>()
  const [editCount, setEditCount] = useState(0)
  const liveTimer = useRef<ReturnType<typeof setTimeout>>()
  const baseId = useId()
  useEffect(() => { if (state.phase === 'ready') setMode(state.draft?.provider ? 'custom' : 'session') }, [state.phase])
  useEffect(() => () => { if (liveTimer.current) clearTimeout(liveTimer.current) }, [])
  const announce = (key: 'saved'|'errorConnection'|'errorSave'|'errorConflict'|'errorReadonly'|'errorInvalid'|'errorHost') => {
    const text = t(key)
    setLive(text)
    if (liveTimer.current) clearTimeout(liveTimer.current)
    liveTimer.current = setTimeout(() => setLive(''), key === 'saved' ? 6000 : 10000)
  }
  const editable = state.phase === 'ready' && state.base?.editable === true
  const draft = state.draft ?? {}
  const original = state.base?.raw ?? {}
  void editCount
  const raw = state.base?.editable === true ? original : { ...draft, ...original }
  const payload = state.base && state.phase === 'ready' ? editPayload(draft, { ...state.base, raw }) : undefined
  const dirty = payload?.dirty ?? false
  const defaultsDraft = draftFromValues(Object.fromEntries(FIELDS.map(field => [field.key, field.default])))
  const atDefaults = FIELDS.every(field => draft[field.key] === defaultsDraft[field.key])
  useEffect(() => { if (!dirty && resetRaw) setResetRaw(undefined) }, [state.revision, dirty])
  let validation: Record<string, string> = {}
  try { if (editable) checkFields(draft) } catch (error) { validation = (error as { fields?: Record<string,string> }).fields ?? {} }
  const fieldError = (key: string) => {
    if (!validation[key] || !submitted) return undefined
    const field = FIELD_BY_KEY[key]
    if (validation[key] === 'route') return t('routeError')
    if (field.type === 'sources') return t('sourcesError')
    if (field.type === 'multi') return t('categoriesError')
    if (field.type === 'select') return t('optionError')
    if (field.type === 'text') return t(field.optional ? 'routeError' : 'directoryError')
    const value = draft[key]?.trim()
    if (!value) return t('required')
    const number = Number(value)
    if (!Number.isFinite(number)) return t('invalidNumber')
    if (field.type === 'integer' && !Number.isSafeInteger(number)) return t('integer')
    return t('rangeError', { min: field.min, max: field.max })
  }
  const save = useCallback(async () => {
    setSubmitted(true); setNotice(null)
    if (!editable || busy || Object.keys(validation).length) { announce('errorInvalid'); return }
    setBusy(true)
    try {
      const result = await model.persist(api.save)
      if (result === 'saved') { setSubmitted(false); setNotice('saved'); announce('saved') }
      else if (result === 'invalid') announce('errorInvalid')
      else if (result === 'conflict') announce('errorConflict')
      else if (result === 'readonly') announce('errorReadonly')
      else announce('errorHost')
    } finally { setBusy(false) }
  }, [model, api, editable, busy, validation, announce])
  const restore = () => {
    if (!editable || busy || !state.draft) return
    const defaults = draftFromValues(Object.fromEntries(FIELDS.map(field => [field.key, field.default])))
    setResetRaw({ base: draft, draft: defaults })
    setSubmitted(false); setNotice(null)
    model.setDraft(defaults)
  }
  const undo = () => { if (resetRaw && state.draft) { model.setDraft(resetRaw.base); setResetRaw(undefined); setSubmitted(false); setNotice(null) } }
  const discard = () => { if (state.base && state.draft && state.phase === 'ready') model.setDraft(draftFromFormat(state.base)); setResetRaw(undefined); setSubmitted(false); setNotice(null) }
  const selectMode = (next: 'session'|'custom') => {
    if (busy) return
    if (next === mode) return
    setMode(next); setSubmitted(false); setNotice(null)
    model.setDraft(next === 'session' ? { provider: '', model: '', reasoningEffort: '' }
      : { provider: draft.provider || ' ', model: draft.model || ' ', reasoningEffort: draft.reasoningEffort || '' })
  }
  const phase = state.phase
  return <div className="memory-page">
    <header>
      <h2>{t('title')}</h2>
      <p>{t('intro')}</p>
    </header>
    <div className="memory-status" role="status" aria-live="polite" aria-atomic="true">{busy ? t('saving') : live || (editable && dirty ? t('modified') : '')}</div>
    {phase === 'loading' && <p role="status">{t('loading')}</p>}
    {phase === 'unavailable' && <div className="memory-alert" role="alert">{t('unavailable')}</div>}
    {phase === 'error' && <div className="memory-alert" role="alert">{t('errorConnection')}</div>}
    {phase === 'readonly' && <div className="memory-alert" role="alert">{t('readonly')}</div>}
    {phase === 'ready' && editable === false && state.base?.writable !== false && <div className="memory-alert" role="alert">{t('readonly')}</div>}
    {notice && notice !== 'saved' && <div className="memory-alert" role="alert">{t(notice)}</div>}
    {state.base && <>{GROUPS.map(group => <section className="memory-group" key={group.id} aria-labelledby={`${baseId}-${group.id}`}>
      <h3 id={`${baseId}-${group.id}`}>{t(group.id)}</h3>
      <p>{t(`${group.id}Hint`)}</p>
      <div className="memory-card">
        {group.id === 'extraction' && <div className="memory-field">
          <label id={`${baseId}-route`}>{t('route')}</label>
          <div className="memory-segment" role="group" aria-labelledby={`${baseId}-route`}>
            <button type="button" aria-pressed={mode === 'session'} disabled={!editable || busy} onClick={() => selectMode('session')}>{t('routeModeSession')}</button>
            <button type="button" aria-pressed={mode === 'custom'} disabled={!editable || busy} onClick={() => selectMode('custom')}>{t('routeModeCustom')}</button>
          </div>
          <p>{t('routeHint')}</p>
        </div>}
        {group.id === 'storage' && <div className="memory-workspace"><span>{t('workspaceNote')}</span><p>{t('workspaceNoteHint')}</p></div>}
        {group.fields.filter(key => group.id !== 'extraction' || mode === 'custom').map(key => {
          const field = FIELD_BY_KEY[key]
          const label = `${baseId}-${key}`
          const hint = `${label}-hint`, error = fieldError(key)
          const optional = field.optional && (mode === 'custom' || group.id !== 'extraction')
          const describedBy = [hint, error ? `${label}-error` : ''].filter(Boolean).join(' ')
          const shared = {
            id: label, name: key, value: draft[key] ?? '', disabled: !editable || busy,
            'aria-describedby': describedBy, 'aria-invalid': error ? true : undefined, required: !optional,
            onChange: (event: { currentTarget: { value: string } }) => { if (event.currentTarget.value !== draft[key]) { setResetRaw(undefined); setNotice(null); setEditCount(n => n + 1); model.update(key, event.currentTarget.value) } },
          }
          return <div className="memory-field" key={key}>
            {field.type === 'multi' ? <label id={label}>{t(key)}</label> : <label htmlFor={label}>{t(key)}</label>}
            {field.type === 'select' ? <select {...shared}>
                {field.options.map((option: string) => <option key={option} value={option}>{t(`${key}Option_${option}`)}</option>)}
              </select>
              : field.type === 'multi' ? <div className="memory-choices" role="group" aria-labelledby={label} aria-describedby={describedBy}>
                {field.options.map((option: string) => {
                  const selected = (draft[key] ?? '').split(/[\r\n,]+/).map(entry => entry.trim()).filter(Boolean)
                  return <label className="memory-choice" key={option}>
                    <input type="checkbox" name={key} value={option} checked={selected.includes(option)} disabled={!editable || busy}
                      onChange={event => {
                        const next = event.currentTarget.checked ? [...new Set([...selected, option])] : selected.filter(entry => entry !== option)
                        setResetRaw(undefined); setNotice(null); setEditCount(n => n + 1); model.update(key, next.join('\n'))
                      }} />
                    <span>{t(`${key}Option_${option}`)}</span>
                  </label>
                })}
              </div>
              : field.type === 'sources' ? <textarea {...shared} rows={3} spellCheck={false} placeholder={t('userSourceKindsPlaceholder')} /> :
                <input {...shared} {...controlsFor(field)} type={field.type === 'text' ? 'text' : 'number'}
                  inputMode={field.type === 'float' ? 'decimal' : field.type === 'integer' ? 'numeric' : undefined}
                  autoComplete="off" spellCheck={false} placeholder={field.placeholder ? t(`${key}Placeholder`) : undefined} />}
            <p id={hint}>{t(`${key}Hint`)}{(field.type === 'integer' || field.type === 'float') && <span> · {t('range', { min: field.min, max: field.max })} · {t('defaultIs', { value: field.default })}</span>}</p>
            {editable && Object.hasOwn(state.base.inherited, key) && field.key !== 'memoryDir' && <div className="memory-meta">{t('inherited', { value: Array.isArray(state.base.inherited[key]) ? state.base.inherited[key].join(', ') : String(state.base.inherited[key] || '—') })}</div>}
            {error && <div className="memory-error" id={`${label}-error`}>{error}</div>}
          </div>
        })}
      </div>
    </section>)}</>}
    {state.base && <>
      <div className="memory-actions">
        <button type="button" className="memory-button memory-primary" disabled={!editable || busy} onClick={() => void save()}>{busy ? t('saving') : t('save')}</button>
        <button type="button" className="memory-button memory-secondary" disabled={!editable || busy || atDefaults} onClick={restore}>{t('reset')}</button>
        {resetRaw && <button type="button" className="memory-button memory-secondary" disabled={busy} onClick={undo}>{t('undoReset')}</button>}
        {dirty && !busy && <span className="memory-meta">{t('modified')}</span>}
      </div>
      <p className="memory-footnote">{t('restartNotice')}</p>
    </>}
  </div>
}
