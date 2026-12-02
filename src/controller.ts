import { useEffect, useRef, useState, type ReactNode } from 'react'
import { editDescription, indexContent, rename, type Content, type Id, type Index } from './model'
import { api, cleanSession, cleanView, message, nextHistory, record, type History, type Session, type View } from './store'

export interface Dialog {
  title: string
  body: ReactNode
  confirm?: string
  cancel?: string
  third?: string
  danger?: boolean
  apply?(form: FormData): Promise<void> | void
}
export type CloseDialog = (result: 'confirm' | 'cancel' | 'third') => void
type Draft = { id: Id; kind: 'name' | 'description'; value: string; stamp: number }
type SaveState = { kind: 'saved' | 'pending' | 'saving' | 'failed'; error?: string }
const blankHistory = (): History => ({ undo: [], redo: [] })
type Snapshot = { current: Session | null; history: History }

export function useController() {
  const state = useRef<Snapshot>({ current: null, history: blankHistory() })
  const [screen, draw] = useState<Snapshot>(state.current)
  const [dialog, setDialog] = useState<{ id: number; spec: Dialog; resolve: CloseDialog }>()
  const [busy, setBusy] = useState(false)
  const [save, setSave] = useState<SaveState>({ kind: 'saved' })
  const [notice, note] = useState('')
  const [viewNotice, setViewNotice] = useState('')
  const [backupNotice, setBackupNotice] = useState('')
  const [draftVersion, redrawDrafts] = useState(0)
  const active = useRef(false)
  const drafts = useRef(new Map<string, Draft>())
  const composing = useRef(new Set<string>())
  const version = useRef(0)
  const dialogId = useRef(0)
  const pendingSince = useRef(0)
  const draftTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const viewTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const viewWrite = useRef<Promise<void> | undefined>(undefined)
  const flushing = useRef<Promise<boolean> | undefined>(undefined)
  const viewVersion = useRef(0)
  const savedViewVersion = useRef(0)
  const lastError = useRef('')
  const noticeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  function notify(text: string) {
    note(text)
    clearTimeout(noticeTimer.current)
    if (text) noticeTimer.current = setTimeout(() => note(''), 8500)
  }

  function publish(current: Session | null, history = state.current.history) {
    state.current = { current, history }
    draw(state.current)
  }
  function install(incoming: Session | null) {
    clearTimeout(draftTimer.current)
    clearTimeout(viewTimer.current)
    drafts.current.clear()
    composing.current.clear()
    redrawDrafts(x => x + 1)
    viewVersion.current = 0
    savedViewVersion.current = 0
    lastError.current = ''
    setSave({ kind: 'saved' })
    setViewNotice('')
    setBackupNotice('')
    publish(incoming ? cleanSession(incoming) : null, blankHistory())
    if (incoming?.warning) setViewNotice(incoming.warning)
  }

  function ask(spec: Dialog) {
    return new Promise<'confirm' | 'cancel' | 'third'>(resolve => {
      setDialog({ id: ++dialogId.current, spec, resolve: result => { setDialog(undefined); resolve(result) } })
    })
  }

  function view(update: (previous: View) => View) {
    const current = state.current.current
    if (!current) return
    const next = update(current.view)
    if (next === current.view) return
    publish({ ...current, view: next })
    viewVersion.current++
    clearTimeout(viewTimer.current)
    viewTimer.current = setTimeout(() => { void flushView() }, 350)
  }

  async function flushView() {
    clearTimeout(viewTimer.current)
    if (viewWrite.current) await viewWrite.current
    const session = state.current.current
    const requested = viewVersion.current
    if (!session || savedViewVersion.current === requested) return
    const writing = api.preferences(session, 'view', session.view)
      .then(() => {
        if (state.current.current?.token !== session.token) return
        savedViewVersion.current = requested
        setViewNotice('')
      })
      .catch(error => {
        if (state.current.current?.token === session.token) setViewNotice('浏览状态保存失败。' + message(error))
      }).finally(() => { if (viewWrite.current === writing) viewWrite.current = undefined })
    viewWrite.current = writing
    await writing
  }

  async function persist(data: Content, history: History) {
    const session = state.current.current
    if (!session) throw new Error('请先打开工作区')
    const revision = await api.save(session, data)
    const latest = state.current.current
    if (!latest || latest.token !== session.token) return
    const updated = cleanView(latest.view, indexContent(data), indexContent(latest.content))
    publish({ ...latest, content: data, revision, view: updated }, history)
    if (JSON.stringify(updated) !== JSON.stringify(latest.view)) {
      viewVersion.current++
      clearTimeout(viewTimer.current)
      viewTimer.current = setTimeout(() => { void flushView() }, 350)
    }
  }

  async function command(operation: (data: Content, index: Index) => boolean) {
    const session = state.current.current
    if (!session) throw new Error('请先打开工作区')
    const data = structuredClone(session.content)
    if (!operation(data, indexContent(data))) return false
    await persist(data, record(state.current.history, session.content))
    return true
  }

  async function undo(action: 'undo' | 'redo') {
    const { current, history } = state.current
    const next = history[action].at(-1)
    if (!current || !next) return
    await persist(next, nextHistory(history, current.content, action))
  }

  function schedule() {
    clearTimeout(draftTimer.current)
    if (!drafts.current.size || lastError.current) return
    const available = [...drafts.current].filter(([key]) => !composing.current.has(key))
    if (!available.length) return
    if (!pendingSince.current) pendingSince.current = performance.now()
    const wait = Math.min(500, Math.max(0, 2000 - (performance.now() - pendingSince.current)))
    draftTimer.current = setTimeout(() => { if (!active.current) void flushDrafts(false, false) }, wait)
  }

  const keyFor = (kind: Draft['kind'], id: Id) => kind + ':' + id
  function updateDraft(kind: Draft['kind'], id: Id, value: string) {
    drafts.current.set(keyFor(kind, id), { id, kind, value, stamp: ++version.current })
    redrawDrafts(x => x + 1)
    lastError.current = ''
    if (!flushing.current) setSave({ kind: 'pending' })
    if (kind === 'description') schedule()
  }
  function getDraft(kind: Draft['kind'], id: Id, value: string) {
    void draftVersion
    return drafts.current.get(keyFor(kind, id))?.value ?? value
  }
  function discard(kind?: Draft['kind'], id?: Id) {
    if (kind && id) drafts.current.delete(keyFor(kind, id))
    else drafts.current.clear()
    redrawDrafts(x => x + 1)
    if (!drafts.current.size) {
      clearTimeout(draftTimer.current)
      pendingSince.current = 0
      lastError.current = ''
      if (!flushing.current) setSave({ kind: 'saved' })
    }
  }
  function compose(kind: Draft['kind'], id: Id, started: boolean) {
    const key = keyFor(kind, id)
    if (started) composing.current.add(key)
    else { composing.current.delete(key); if (kind === 'description') schedule() }
  }

  async function flushDrafts(everyField = true, drain = true): Promise<boolean> {
    clearTimeout(draftTimer.current)
    if (flushing.current) {
      if (!(await flushing.current)) return false
      if (!drain) return true
    }
    const submit = async () => {
      do {
        const batch = [...drafts.current].filter(([key, draft]) => (everyField || draft.kind === 'description') && !composing.current.has(key))
        if (!batch.length) return everyField ? composing.current.size === 0 : true
        for (const [key, draft] of batch) {
          setSave({ kind: 'saving' })
          try {
            await command((_data, index) => draft.kind === 'name'
              ? rename(index, { type: 'node', id: draft.id }, draft.value)
              : editDescription(index, draft.id, draft.value))
          } catch (error) {
            lastError.current = message(error)
            setSave({ kind: 'failed', error: lastError.current })
            return false
          }
          if (drafts.current.get(key)?.stamp === draft.stamp) drafts.current.delete(key)
          redrawDrafts(x => x + 1)
        }
        if (drain && [...drafts.current.keys()].every(key => composing.current.has(key))) break
      } while (drain && drafts.current.size)
      pendingSince.current = 0
      lastError.current = ''
      setSave(drafts.current.size ? { kind: 'pending' } : { kind: 'saved' })
      return !everyField || composing.current.size === 0
    }
    const job = submit()
    flushing.current = job
    try { return await job } finally {
      if (flushing.current === job) {
        flushing.current = undefined
        if ([...drafts.current.values()].some(draft => draft.kind === 'description')) schedule()
      }
    }
  }

  async function protectDraft(): Promise<boolean> {
    if (composing.current.size) {
      notify('请先完成当前输入法组字')
      return false
    }
    while (!(await flushDrafts())) {
      if (composing.current.size) return false
      const result = await ask({ title: '无法保存编辑', body: lastError.current || '工作区暂时不可写',
        confirm: '重试保存', third: '放弃草稿', cancel: '返回编辑' })
      if (result === 'cancel') return false
      if (result === 'third') { discard(); return true }
    }
    return true
  }

  async function run(task: () => Promise<void> | void, options: { draft?: boolean; indicator?: boolean } = {}) {
    if (active.current) return
    active.current = true
    if (options.indicator) setBusy(true)
    try {
      if (options.draft !== false && !(await protectDraft())) return
      await task()
    } catch (error) { notify(message(error)) }
    finally {
      active.current = false
      if (options.indicator) setBusy(false)
      if ([...drafts.current.values()].some(draft => draft.kind === 'description')) schedule()
    }
  }

  async function settings(kind: 'theme' | 'settings', data: Session['theme'] | Session['settings']) {
    const current = state.current.current
    if (!current) return
    await api.preferences(current, kind, data)
    const latest = state.current.current
    if (latest?.token === current.token) publish({ ...latest, [kind]: data })
  }

  useEffect(() => {
    const token = screen.current?.token
    if (!token) return
    let ready = true
    async function check() {
      const session = state.current.current
      if (!ready || active.current || !session || session.token !== token) return
      try {
        const status = await api.backups<string | null>(session, 'auto')
        if (status && ready) setBackupNotice(status)
      } catch (error) { if (ready) setBackupNotice(message(error)) }
    }
    const first = setTimeout(check, 1200)
    const cycle = setInterval(check, 5000)
    return () => { ready = false; clearTimeout(first); clearInterval(cycle) }
  }, [screen.current?.token])

  return { screen, state, busy, dialog, save, notice, viewNotice, backupNotice, notify, ask, install, view, flushView,
    command, undo, protectDraft, run, settings, updateDraft, getDraft, discard, compose, flushDrafts }
}

export type Controller = ReturnType<typeof useController>
