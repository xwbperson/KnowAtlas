import { useEffect, useRef, useState, type ReactNode } from 'react'
import { editDescription, editTags, indexContent, nameOf, rename, type Content, type Id, type Index, type Node } from './model'
import { api, cleanSession, cleanView, message, nextHistory, record, type History, type LatestBackup, type Session, type View } from './store'
import { applyContentPatch, contentPatch, diffContent, type ContentPatch } from './changes'

export interface Dialog {
  title: string
  body: ReactNode
  confirm?: string
  cancel?: string
  third?: string
  secondary?: { label: string; apply(form: FormData): Promise<string | void> }
  danger?: boolean
  apply?(form: FormData): Promise<void> | void
}
export type CloseDialog = (result: 'confirm' | 'cancel' | 'third') => void
type TextField = 'name' | 'description'
type Draft = { id: Id; stamp: number } & (
  { kind: TextField; value: string } | { kind: 'tags'; value: string[] }
)
type SaveState = { kind: 'saved' | 'pending' | 'saving' | 'failed'; error?: string }
type RunTask = () => Promise<void | boolean> | void | boolean
type RunOptions = { draft?: boolean; indicator?: boolean; whenBusy?: 'navigate' | 'close' | 'edit' }
type PendingRun = { task: RunTask; options: RunOptions; token: string | undefined }
const blankHistory = (): History => ({ undo: [], redo: [] })
type Snapshot = { current: Session | null; history: History }

export function useController() {
  const state = useRef<Snapshot>({ current: null, history: blankHistory() })
  const [screen, draw] = useState<Snapshot>(state.current)
  const [dialog, setDialog] = useState<{ id: number; spec: Dialog; resolve: CloseDialog }>()
  const [busy, setBusy] = useState(false)
  const [save, setSave] = useState<SaveState>({ kind: 'saved' })
  const [writingContent, setWritingContent] = useState(false)
  const [notice, note] = useState('')
  const [viewNotice, setViewNotice] = useState('')
  const [backupNotice, setBackupNotice] = useState('')
  const [latestBackup, setLatestBackup] = useState<LatestBackup | null>()
  const backupRead = useRef(0)
  const [draftVersion, redrawDrafts] = useState(0)
  const active = useRef(false)
  const deferred = useRef<PendingRun | undefined>(undefined)
  const queuedEdits = useRef<PendingRun[]>([])
  const drafts = useRef(new Map<string, Draft>())
  const composing = useRef(new Set<string>())
  const version = useRef(0)
  const dialogId = useRef(0)
  const pendingSince = useRef(0)
  const draftTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const viewTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const viewWrite = useRef<Promise<string | undefined> | undefined>(undefined)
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
  function install(incoming: Session | null, history = blankHistory()) {
    clearTimeout(draftTimer.current)
    clearTimeout(viewTimer.current)
    queuedEdits.current = []
    drafts.current.clear()
    composing.current.clear()
    pendingSince.current = 0
    redrawDrafts(x => x + 1)
    viewVersion.current = 0
    savedViewVersion.current = 0
    lastError.current = ''
    setSave({ kind: 'saved' })
    setViewNotice('')
    setBackupNotice('')
    setLatestBackup(undefined)
    const cleaned = incoming ? cleanSession(incoming) : null
    publish(cleaned, history)
    if (cleaned?.warning) setViewNotice(cleaned.warning)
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
    while (viewWrite.current) await viewWrite.current
    const session = state.current.current
    const requested = viewVersion.current
    if (!session || savedViewVersion.current === requested) return
    const writing = api.preferences(session, 'view', session.view)
      .then(() => {
        if (state.current.current?.token === session.token) {
          savedViewVersion.current = requested
          setViewNotice('')
        }
        return undefined
      })
      .catch(error => {
        const reason = message(error) || '浏览状态暂时不可写'
        if (state.current.current?.token === session.token) setViewNotice('浏览状态保存失败。' + reason)
        return reason
      }).finally(() => { if (viewWrite.current === writing) viewWrite.current = undefined })
    viewWrite.current = writing
    return writing
  }

  async function persist(data: Content, patch: ContentPatch, history: History) {
    const session = state.current.current
    if (!session) throw new Error('请先打开工作区')
    setWritingContent(true)
    let revision: string
    try { revision = await api.save(session, patch) }
    finally { setWritingContent(false) }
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

  async function command(operation: (data: Content, index: Index) => boolean,
    beforeCommit?: (patch: ContentPatch) => Promise<void>) {
    const session = state.current.current
    if (!session) throw new Error('请先打开工作区')
    const data = structuredClone(session.content)
    if (!operation(data, indexContent(data))) return false
    const change = diffContent(session.content, data)
    if (!change.items.length && !change.nodes.length) return false
    const patch = contentPatch(change, 'after')
    await beforeCommit?.(patch)
    await persist(data, patch, record(state.current.history, change))
    return true
  }

  async function undo(action: 'undo' | 'redo') {
    const { current, history } = state.current
    const change = history[action].at(-1)
    if (!current || !change) return
    const patch = contentPatch(change, action === 'undo' ? 'before' : 'after')
    await persist(applyContentPatch(current.content, patch), patch, nextHistory(history, action))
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
  function stageDraft(draft: Draft) {
    drafts.current.set(keyFor(draft.kind, draft.id), draft)
    redrawDrafts(x => x + 1)
    lastError.current = ''
    if (!flushing.current) setSave({ kind: 'pending' })
  }
  function updateDraft(kind: TextField, id: Id, value: string) {
    stageDraft({ id, kind, value, stamp: ++version.current })
    if (kind === 'description') schedule()
  }
  function getDraft(kind: TextField, id: Id, value: string) {
    void draftVersion
    const draft = drafts.current.get(keyFor(kind, id))
    return draft && draft.kind !== 'tags' ? draft.value : value
  }
  function getTags(node: Node) {
    const draft = drafts.current.get(keyFor('tags', node.id))
    return draft?.kind === 'tags' ? draft.value : node.tags
  }
  function updateTag(node: Node, input: string, remove = false): boolean {
    if (active.current) {
      notify('正在处理上一项操作，请稍后重试标签编辑')
      return false
    }
    if (composing.current.size) {
      notify('请先完成当前输入法组字')
      return false
    }
    let tag: string
    try { tag = nameOf(input) }
    catch (error) { notify(message(error)); return false }
    const current = state.current.current?.content.nodes.find(row => row.id === node.id)
    if (!current) return false
    const tags = getTags(current)
    if (tags.includes(tag) === !remove) return true
    const value = remove ? tags.filter(label => label !== tag) : [...tags, tag]
    stageDraft({ id: node.id, kind: 'tags', value, stamp: ++version.current })
    if (!flushing.current) void flushDrafts()
    return true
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
    while (flushing.current) {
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
            await command((_data, index) => {
              if (draft.kind === 'tags') return editTags(index, draft.id, draft.value)
              if (draft.kind === 'name') return rename(index, { type: 'node', id: draft.id }, draft.value)
              return editDescription(index, draft.id, draft.value)
            })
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
        const pendingTag = [...drafts.current].some(([key, draft]) => draft.kind === 'tags' && !composing.current.has(key))
        if (pendingTag && !active.current && !lastError.current) void flushDrafts()
        else if ([...drafts.current.values()].some(draft => draft.kind === 'description')) schedule()
      }
    }
  }

  async function finishEditing(): Promise<boolean> {
    if (!active.current) return flushDrafts()
    if (!drafts.current.size && !composing.current.size) return true
    notify('正在处理上一项操作，编辑草稿已保留')
    return false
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

  async function run(task: RunTask, options: RunOptions = {}) {
    if (active.current) {
      const pending = { task, options, token: state.current.current?.token }
      const closing = deferred.current?.options.whenBusy === 'close'
      if (options.whenBusy === 'edit' && !closing) {
        queuedEdits.current.push(pending)
      } else if (options.whenBusy === 'close' || (options.whenBusy === 'navigate' && !closing)) {
        deferred.current = pending
      } else notify(closing ? '窗口正在关闭' : '正在处理上一项操作，请稍后重试')
      return
    }
    active.current = true
    if (options.indicator) setBusy(true)
    let completed = false
    let errorText = ''
    try {
      if (options.draft !== false && !(await protectDraft())) return
      completed = (await task()) !== false
    } catch (error) { errorText = message(error) }
    finally {
      active.current = false
      if (options.indicator) setBusy(false)
      if (!completed && queuedEdits.current.length) {
        errorText = [errorText, '后续编辑未执行，请重试'].filter(Boolean).join('。')
        queuedEdits.current = []
      }
      if (errorText) notify(errorText)
      // Preserve the order of discrete edits before a deferred navigation or close.
      const edit = queuedEdits.current.shift()
      const pending = edit ?? deferred.current
      if (!edit) deferred.current = undefined
      if (completed && pending && (pending.options.whenBusy === 'close' || pending.token === state.current.current?.token)) {
        void run(pending.task, pending.options)
      } else if ([...drafts.current.values()].some(draft => draft.kind === 'description')) schedule()
    }
  }

  async function settings(data: Pick<Session, 'theme'> & Partial<Pick<Session, 'settings'>>) {
    const current = state.current.current
    if (!current) return
    if (data.settings) await api.preferences(current, 'configuration', data)
    else await api.preferences(current, 'theme', data.theme)
    const latest = state.current.current
    if (latest?.token === current.token) publish({ ...latest, ...data })
  }

  async function refreshBackup(session: Session) {
    const request = ++backupRead.current
    const current = () => state.current.current?.token === session.token && request === backupRead.current
    try {
      const latest = await api.backups<LatestBackup | null>(session, 'latest')
      if (current()) setLatestBackup(latest)
    } catch (error) {
      if (current()) setBackupNotice('无法读取最近备份。' + message(error))
    }
  }

  async function createBackup(session: Session, kind: 'manual' | 'protected') {
    await api.backups(session, kind)
    if (state.current.current?.token === session.token) void refreshBackup(session)
  }

  useEffect(() => {
    if (!screen.current) return
    const token = screen.current.token
    void refreshBackup(screen.current)
    let ready = true
    async function check() {
      const session = state.current.current
      if (!ready || active.current || !session || session.token !== token) return
      try {
        const status = await api.backups<string | null>(session, 'auto')
        if (status && ready) {
          setBackupNotice(status)
          void refreshBackup(session)
        }
      } catch (error) { if (ready) setBackupNotice(message(error)) }
    }
    const first = setTimeout(check, 1200)
    const cycle = setInterval(check, 5000)
    return () => { ready = false; clearTimeout(first); clearInterval(cycle) }
  }, [screen.current?.token])

  const saveState: SaveState = writingContent ? { kind: 'saving' }
    : queuedEdits.current.length && save.kind === 'saved' ? { kind: 'pending' } : save
  return { screen, state, busy, dialog, save: saveState, notice, viewNotice, backupNotice, notify, ask, install, view, flushView,
    command, undo, run, settings, latestBackup, createBackup, updateDraft, getDraft, getTags, updateTag, discard, compose, finishEditing }
}

export type Controller = ReturnType<typeof useController>
