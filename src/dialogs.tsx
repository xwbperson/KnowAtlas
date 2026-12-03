import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { ArrowDownToLine, ArrowUpRight, Check, ChevronRight, FolderOpen, GitFork, Plus, X } from 'lucide-react'
import { Canvas } from './Canvas'
import type { CloseDialog, Dialog } from './controller'
import type { Exchange, ImportRoot } from './exchange'
import { importTotals, validateTheme } from './exchange'
import type { Mastery } from './mastery'
import { hasNameLineBreak, indexContent, type Content, type Direction } from './model'
import { layoutNames, message, type Backup, type Settings } from './store'
import { dark, fields, groups, light, type Rule, type Theme } from './theme'

export function Modal({ spec, resolve }: { spec: Dialog; resolve: CloseDialog }) {
  const element = useRef<HTMLDialogElement>(null)
  const [error, setError] = useState('')
  const [feedback, setFeedback] = useState('')
  const [working, setWorking] = useState(false)
  const pending = useRef(false)
  useLayoutEffect(() => { element.current?.showModal() }, [])
  async function submit(form: HTMLFormElement, secondary = false) {
    if (pending.current) return
    pending.current = true
    setError('')
    setFeedback('')
    setWorking(true)
    try {
      const data = new FormData(form)
      if (secondary && spec.secondary) {
        const feedback = await spec.secondary.apply(data)
        if (feedback) setFeedback(feedback)
      } else {
        await spec.apply?.(data)
        resolve('confirm')
      }
    } catch (error) {
      setError(message(error))
    } finally {
      pending.current = false
      setWorking(false)
    }
  }
  return <dialog ref={element} className="modal" aria-labelledby="modal-title"
    onCancel={event => { event.preventDefault(); if (!working) resolve('cancel') }}>
    <form onSubmit={event => { event.preventDefault(); void submit(event.currentTarget) }}>
      <header className="modal-header"><h2 id="modal-title">{spec.title}</h2>
        <button type="button" className="icon" disabled={working} aria-label="关闭" onClick={() => resolve('cancel')}><X /></button>
      </header>
      <div className="modal-body">{spec.body}{error && <p className="inline-error" role="alert">{error}</p>}
        {feedback && <p className="backup-copy-result break-path" role="status">{feedback}</p>}</div>
      <footer className="modal-footer">
        {spec.third && <button type="button" className="button text-danger" disabled={working} onClick={() => resolve('third')}>{spec.third}</button>}
        {spec.secondary && <button type="button" className="button" disabled={working}
          onClick={event => { if (event.currentTarget.form) void submit(event.currentTarget.form, true) }}>{spec.secondary.label}</button>}
        <span className="spacer" />
        <button type="button" className="button" disabled={working} onClick={() => resolve('cancel')}>{spec.cancel ?? '取消'}</button>
        {spec.confirm && <button type="submit" className={'button ' + (spec.danger ? 'danger' : 'primary')} disabled={working}>
          {working ? '正在处理…' : spec.confirm}</button>}
      </footer>
    </form>
  </dialog>
}

type MenuLabel = { text: string; icon?: ReactNode; disabled?: boolean }
type MenuAction = MenuLabel & { run(): void; shortcut?: string; danger?: boolean; checked?: boolean; title?: string }
export type MenuEntry = MenuAction | (MenuLabel & { children: MenuAction[] }) | null
export function PopupMenu({ entries, x, y, close }: { entries: MenuEntry[]; x: number; y: number; close(): void }) {
  const menu = useRef<HTMLDivElement>(null)
  const sub = useRef<HTMLDivElement>(null)
  const [branch, setBranch] = useState<{ anchor: HTMLButtonElement; entries: MenuAction[]; label: string }>()
  const [position, setPosition] = useState({ left: x, top: y })
  const [subPosition, setSubPosition] = useState({ left: x, top: y })
  useLayoutEffect(() => {
    const element = menu.current
    if (!element) return
    const origin = document.activeElement
    setPosition({ left: Math.min(Math.max(6, x), innerWidth - element.offsetWidth - 6),
      top: Math.min(Math.max(6, y), innerHeight - element.offsetHeight - 6) })
    element.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus({ preventScroll: true })
    return () => {
      requestAnimationFrame(() => {
        if (document.activeElement === document.body && origin instanceof HTMLElement && origin.isConnected) origin.focus({ preventScroll: true })
      })
    }
  }, [x, y])
  useLayoutEffect(() => {
    const popup = sub.current
    if (!branch || !popup) return
    const anchor = branch.anchor.getBoundingClientRect()
    const left = anchor.right + popup.offsetWidth + 10 <= innerWidth
      ? anchor.right + 4 : anchor.left - popup.offsetWidth - 4
    setSubPosition({ left: Math.max(6, left), top: Math.min(Math.max(6, anchor.top), innerHeight - popup.offsetHeight - 6) })
    const active = popup.querySelector<HTMLButtonElement>('[aria-checked=true]') ?? popup.querySelector<HTMLButtonElement>('button:not(:disabled)')
    active?.focus({ preventScroll: true })
  }, [branch])
  useEffect(() => {
    function dismiss(event: PointerEvent) {
      const target = event.target as Node
      if (!menu.current?.contains(target) && !sub.current?.contains(target)) close()
    }
    window.addEventListener('pointerdown', dismiss)
    return () => window.removeEventListener('pointerdown', dismiss)
  }, [close])
  function navigate(event: KeyboardEvent<HTMLDivElement>, inBranch = false) {
    if (inBranch && (event.key === 'ArrowLeft' || event.key === 'Escape')) {
      event.preventDefault()
      branch?.anchor.focus({ preventScroll: true })
      setBranch(undefined)
    } else if (event.key === 'Escape' || event.key === 'Tab') {
      event.preventDefault()
      close()
    } else if (!inBranch && event.key === 'ArrowRight' && document.activeElement instanceof HTMLButtonElement
      && document.activeElement.hasAttribute('aria-haspopup')) {
      event.preventDefault()
      document.activeElement.click()
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')]
      const at = buttons.indexOf(document.activeElement as HTMLButtonElement)
      buttons[(at + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length]?.focus()
    }
  }
  function action(entry: MenuAction, index: number) {
    return <button key={index} type="button" role={entry.checked === undefined ? 'menuitem' : 'menuitemradio'}
      aria-checked={entry.checked} disabled={entry.disabled} title={entry.title}
      aria-keyshortcuts={entry.shortcut?.replaceAll('Ctrl', 'Control')}
      className={entry.danger ? 'text-danger' : undefined} onClick={() => { close(); entry.run() }}>
      <span className="popup-icon" aria-hidden="true">{entry.checked ? <Check /> : entry.icon}</span>
      <span>{entry.text}</span>{entry.shortcut && <kbd aria-hidden="true">{entry.shortcut}</kbd>}
    </button>
  }
  return <>
    <div ref={menu} role="menu" className="popup" style={position} onContextMenu={event => event.preventDefault()}
      onKeyDown={event => navigate(event)}>
      {entries.map((entry, index) => {
        if (!entry) return <hr key={index} />
        if (!('children' in entry)) return action(entry, index)
        return <button key={index} type="button" role="menuitem" disabled={entry.disabled} aria-haspopup="menu"
          aria-expanded={branch?.entries === entry.children}
          onClick={event => setBranch({ anchor: event.currentTarget, entries: entry.children, label: entry.text })}>
          <span className="popup-icon" aria-hidden="true">{entry.icon}</span><span>{entry.text}</span><ChevronRight size={14} aria-hidden="true" />
        </button>
      })}
    </div>
    {branch && <div ref={sub} role="menu" className="popup" aria-label={branch.label} style={subPosition}
      onContextMenu={event => event.preventDefault()} onKeyDown={event => navigate(event, true)}>
      {branch.entries.map(action)}
    </div>}
  </>
}

export function Startup({ open, create, restore, importWorkspace, busy }: {
  open(): void; create(): void; restore(): void; importWorkspace(): void; busy: boolean
}) {
  return <div className="startup">
    <section className="startup-inner">
      <div className="brand-lockup"><span className="brand-icon"><GitFork size={22} /></span><span>KnowAtlas</span></div>
      <h1>知识工作区</h1>
      <p>把学到的知识组织成树。内容与浏览状态保存在你选择的本地目录。</p>
      <div className="startup-actions">
        <button disabled={busy} className="button primary" onClick={open}><FolderOpen size={18} /> 打开工作区</button>
        <button disabled={busy} className="button" onClick={create}><Plus size={18} /> 创建工作区</button>
      </div>
      <div className="startup-more">
        <button disabled={busy} className="text-button" onClick={restore}><ArrowDownToLine size={16} /> 从完整备份恢复到新目录</button>
        <button disabled={busy} className="text-button" onClick={importWorkspace}>从 JSON 创建工作区 <ArrowUpRight size={14} /></button>
      </div>
    </section>
    <div className="startup-illustration" aria-hidden>
      <div className="illustration-grid">
        <div className="sample-root"><GitFork size={20} /> 知识树</div>
        <div className="sample-branch sample-branch-top">概念</div>
        <div className="sample-branch sample-branch-bottom">应用</div>
        <div className="sample-leaf sample-leaf-top">定义</div>
        <div className="sample-leaf sample-leaf-bottom">例子</div>
        <span className="sample-trunk" /><span className="sample-twig" />
      </div>
    </div>
  </div>
}

export function NameInput({ value = '', id = 'name', label = '名称', help }: { value?: string; id?: string; label?: string; help?: string }) {
  const input = useRef<HTMLInputElement>(null)
  const [pasteError, setPasteError] = useState(false)
  useEffect(() => { input.current?.select() }, [])
  return <div className="field">
    <label htmlFor={id}>{label}</label>
    <input ref={input} id={id} name="name" className="input" autoFocus required defaultValue={value} autoComplete="off"
      onPaste={event => {
        if (hasNameLineBreak(event.clipboardData.getData('text/plain'))) { event.preventDefault(); setPasteError(true) }
      }}
      onInput={() => setPasteError(false)}
      onKeyDown={event => { if (event.key === 'Enter' && (event.nativeEvent.isComposing || event.keyCode === 229)) event.preventDefault() }} />
    {pasteError && <small className="inline-error" role="status">请粘贴单行名称。</small>}
    {help && <small>{help}</small>}
  </div>
}

export function ImportPanel({ exchange, roots, target, existingTags }: { exchange: Exchange; roots: ImportRoot[]; target: string; existingTags: Set<string> }) {
  const [skipped, setSkipped] = useState(new Set<number>())
  const collisions = roots.map((root, index) => ({ ...root, index })).filter(root => root.conflict)
  const totals = useMemo(() => skipped.size ? importTotals(roots, skipped)
    : { retained: exchange.count, excluded: 0, tags: exchange.tags }, [exchange, roots, skipped])
  return <div className="import-panel">
    <p><strong>{target}</strong></p>
    <p aria-live="polite">{totals.retained} 个内容实体 · {totals.tags.filter(tag => !existingTags.has(tag)).length} 个新增标签</p>
    {!!exchange.unknown.length && <div className="soft-warning"><strong>确认后将忽略 {exchange.unknown.length} 个未知字段</strong>
      <ul>{exchange.unknown.map(path => <li key={path}>{path}</li>)}</ul></div>}
    {!!collisions.length && <fieldset><legend>同名冲突</legend>
      {collisions.map(({ name, index }) => <div key={index} className="conflict-row">
        <label htmlFor={'import-' + index}>{name}</label>
        <input className="input" id={'import-' + index} name={'rename-' + index} disabled={skipped.has(index)} required
          placeholder="输入新名称" />
        <label><input type="checkbox" name={'skip-' + index} onChange={event => {
          const next = new Set(skipped)
          if (event.target.checked) next.add(index)
          else next.delete(index)
          setSkipped(next)
        }} /> 跳过</label>
      </div>)}
      {!!skipped.size && <small>将跳过 {skipped.size} 个根条目，共 {totals.excluded} 个内容实体</small>}
    </fieldset>}
  </div>
}

const sampleData: Content = {
  items: [{ id: 'tree', kind: 'tree', parentId: null, rootId: 'root', name: '知识树', order: 0, createdAt: '', updatedAt: '' }],
  nodes: [
    { id: 'root', name: '知识树', parentId: null, order: 0, mastery: null },
    { id: 'a', name: '定义与性质', parentId: 'root', order: 0, mastery: 1 },
    { id: 'b', name: '公式 $a^2+b^2=c^2$', parentId: 'root', order: 1, mastery: 2 },
    { id: 'c', name: '应用示例', parentId: 'a', order: 0, mastery: 3 },
    { id: 'd', name: '综合运用', parentId: 'b', order: 0, mastery: 4 },
  ].map(node => ({ ...node, mastery: node.mastery as Mastery, treeId: 'tree', description: '', tags: [], createdAt: '', updatedAt: '' })),
}
const sample = indexContent(sampleData)
const noop = () => undefined

export function ThemePanel({ theme, settings, unknown = [], previewOnly = false, onChange, onError }: {
  theme: Theme; settings: Settings; unknown?: string[]; previewOnly?: boolean
  onChange(theme: Theme, settings: Settings): void
  onError?(error: string): void
}) {
  const [draft, setDraft] = useState<Record<string, unknown>>(structuredClone(theme))
  const [preferences, setPreferences] = useState(settings)
  const [direction, setDirection] = useState<Direction>(settings.layout)
  const [error, setError] = useState('')
  const [current, setCurrent] = useState(theme)

  function update(value: Record<string, unknown>, prefs: Settings) {
    setDraft(value)
    setPreferences(prefs)
    try {
      const validated = validateTheme(value)
      setError('')
      setCurrent(validated)
      onError?.('')
      onChange(validated, prefs)
    } catch (error) { setError(message(error)); onError?.(message(error)) }
  }

  function input(name: string, rule: Rule, value: unknown, change: (value: unknown) => void): ReactNode {
    if (rule.type === 'group') {
      const values = value as Record<string, unknown>
      return <fieldset className="theme-field-group" key={name}>
        <legend>{rule.label}</legend>
        <div className="theme-fields">{Object.entries(rule.fields).map(([key, child]) =>
          input(key, child, values[key], value => change({ ...values, [key]: value })))}</div>
      </fieldset>
    }
    return <label className="theme-field" key={name}><span>{rule.label}</span>
      {rule.type === 'select' ? <select aria-label={rule.label} value={String(value)} onChange={event => change(rule.numeric ? Number(event.target.value) : event.target.value)}>
        {Object.entries(rule.choices).map(([k, label]) => <option key={k} value={k}>{label}</option>)}
      </select> : rule.type === 'number' ? <input className="input" type="number" required min={rule.min} max={rule.max} step="any"
        title={rule.min + '–' + rule.max} value={typeof value === 'number' ? value : ''}
        onChange={event => change(event.target.value === '' ? null : Number(event.target.value))} />
        : <input className="input" required type={rule.type === 'color' ? 'color' : 'text'} value={String(value)}
          onChange={event => change(event.target.value)} />}
    </label>
  }

  return <div className="theme-panel">
    {previewOnly && <p><strong>{theme.name}</strong> · 应用于当前工作区的全部知识树</p>}
    {!!unknown.length && <div className="soft-warning"><strong>确认后将忽略 {unknown.length} 个未知字段</strong>
      <ul>{unknown.map(path => <li key={path}>{path}</li>)}</ul></div>}
    <div className="theme-sample">
      <Canvas index={sample} root="root" theme={current}
        view={{ collapsed: [], selected: 'root', layout: direction, viewport: null }}
        update={noop} select={noop} rename={noop} toggle={noop} context={noop} drop={noop} note={noop} preview />
    </div>
    <label className="form-row theme-direction">预览布局 <select value={direction} onChange={event => setDirection(event.target.value as Direction)}>
      {Object.entries(layoutNames).map(([id, label]) => <option key={id} value={id}>{label}</option>)}</select></label>
    {!previewOnly && <>
      <div className="form-row theme-presets">
        <button className="button" type="button" onClick={() => update(light, { ...preferences, appearance: 'light' })}>浅色预设</button>
        <button className="button" type="button" onClick={() => update(dark, { ...preferences, appearance: 'dark' })}>深色预设</button>
      </div>
      <div className="theme-fields">
        {Object.entries(fields).map(([key, rule]) => input(key, rule, draft[key], value => update({ ...draft, [key]: value }, preferences)))}
        <label className="theme-field">界面外观<select value={preferences.appearance} onChange={event => update(draft, { ...preferences,
          appearance: event.target.value === 'dark' ? 'dark' : 'light' })}><option value="light">浅色</option><option value="dark">深色</option></select></label>
        <label className="theme-field">默认布局<select value={preferences.layout} onChange={event => update(draft, { ...preferences, layout: event.target.value as Direction })}>
          {Object.entries(layoutNames).map(([id, label]) => <option key={id} value={id}>{label}</option>)}</select></label>
        <label className="theme-field">默认展开层级<input className="input" type="number" min={0} max={20} required
          value={preferences.expandDepth} onChange={event => update(draft, { ...preferences, expandDepth: Number(event.target.value) })} /></label>
      </div>
      {Object.entries(groups).map(([key, group]) => {
        const values = draft[key] as Record<string, unknown>
        return <details className="theme-section" key={key}>
          <summary>{group.label}</summary><div className="theme-fields">{Object.entries(group.fields).map(([name, rule]) =>
            input(name, rule, values[name], value => update({ ...draft, [key]: { ...values, [name]: value } }, preferences)))}</div>
        </details>
      })}
      {error && <p className="inline-error">{error}</p>}
    </>}
  </div>
}

export function BackupList({ backups, revision }: { backups: Backup[]; revision: string }) {
  const kinds = { auto: '自动备份', manual: '手动备份', protected: '操作前备份' }
  const latest = backups.find(backup => backup.valid)
  return <div className="backup-list">
    {latest?.createdAt && <p className="backup-summary-detail">最近备份于 {new Date(latest.createdAt).toLocaleString('zh-CN')} ·
      {latest.revision === revision ? ' 当前内容已备份' : ' 此后有内容变更'}</p>}
    {backups.length ? backups.map(backup => <label key={backup.path} className="backup-row" title={backup.path}>
      <input name="backup" type="radio" value={backup.path} disabled={!backup.valid} defaultChecked={backup === latest} />
      <span><strong>{kinds[backup.kind]}</strong><small>{backup.createdAt ? new Date(backup.createdAt).toLocaleString('zh-CN') : backup.path}</small></span>
      <small>{backup.valid ? '数据版本 ' + backup.dataVersion : backup.error ?? '身份不符'}</small>
    </label>) : <p className="muted">此工作区还没有备份。</p>}
  </div>
}
