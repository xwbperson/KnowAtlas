import { useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { ArrowDownToLine, ArrowUpRight, FolderOpen, GitFork, Plus, X } from 'lucide-react'
import { Canvas } from './Canvas'
import type { CloseDialog, Dialog } from './controller'
import type { Exchange, ImportRoot } from './exchange'
import { importTotals, validateTheme } from './exchange'
import { hasNameLineBreak, indexContent, type Content, type Direction } from './model'
import { layoutNames, message, type Backup, type Settings } from './store'
import { dark, fields, groups, light, type Theme } from './theme'

export function Modal({ spec, resolve }: { spec: Dialog; resolve: CloseDialog }) {
  const element = useRef<HTMLDialogElement>(null)
  const [error, setError] = useState('')
  const [working, setWorking] = useState(false)
  useLayoutEffect(() => { element.current?.showModal() }, [])
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (working) return
    setError('')
    setWorking(true)
    try {
      await spec.apply?.(new FormData(event.currentTarget))
      resolve('confirm')
    } catch (error) {
      setError(message(error))
      setWorking(false)
    }
  }
  return <dialog ref={element} className="modal" aria-labelledby="modal-title"
    onCancel={event => { event.preventDefault(); if (!working) resolve('cancel') }}>
    <form onSubmit={submit}>
      <header className="modal-header"><h2 id="modal-title">{spec.title}</h2>
        <button type="button" className="icon" disabled={working} aria-label="关闭" onClick={() => resolve('cancel')}><X /></button>
      </header>
      <div className="modal-body">{spec.body}{error && <p className="inline-error" role="alert">{error}</p>}</div>
      <footer className="modal-footer">
        {spec.third && <button type="button" className="button text-danger" disabled={working} onClick={() => resolve('third')}>{spec.third}</button>}
        <span className="spacer" />
        <button type="button" className="button" disabled={working} onClick={() => resolve('cancel')}>{spec.cancel ?? '取消'}</button>
        {spec.confirm && <button type="submit" className={'button ' + (spec.danger ? 'danger' : 'primary')} disabled={working}>
          {working ? '正在处理…' : spec.confirm}</button>}
      </footer>
    </form>
  </dialog>
}

export type MenuEntry = { text: string; run(): void; icon?: ReactNode; shortcut?: string; disabled?: boolean; danger?: boolean } | null
export function PopupMenu({ entries, x, y, close }: { entries: MenuEntry[]; x: number; y: number; close(): void }) {
  const menu = useRef<HTMLDivElement>(null)
  const [position, setPosition] = useState({ left: x, top: y })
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
  useEffect(() => {
    function dismiss(event: PointerEvent) { if (!menu.current?.contains(event.target as Node)) close() }
    window.addEventListener('pointerdown', dismiss)
    return () => window.removeEventListener('pointerdown', dismiss)
  }, [close])
  return <div ref={menu} role="menu" className="popup" style={position} onContextMenu={event => event.preventDefault()}
    onKeyDown={event => {
      const buttons = [...(menu.current?.querySelectorAll('button:not(:disabled)') ?? [])] as HTMLButtonElement[]
      const index = buttons.indexOf(document.activeElement as HTMLButtonElement)
      if (event.key === 'Escape' || event.key === 'Tab') { event.preventDefault(); close() }
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault()
        buttons[(index + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length]?.focus()
      }
    }}>
    {entries.map((entry, index) => entry ? <button key={index} type="button" role="menuitem" disabled={entry.disabled}
      aria-keyshortcuts={entry.shortcut?.replaceAll('Ctrl', 'Control')}
      className={entry.danger ? 'text-danger' : undefined} onClick={() => { close(); entry.run() }}>
      <span className="popup-icon" aria-hidden="true">{entry.icon}</span><span>{entry.text}</span>{entry.shortcut && <kbd aria-hidden="true">{entry.shortcut}</kbd>}
    </button> : <hr key={index} />)}
  </div>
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
    { id: 'root', name: '知识树', parentId: null, order: 0 },
    { id: 'a', name: '定义与性质', parentId: 'root', order: 0 },
    { id: 'b', name: '公式 $a^2+b^2=c^2$', parentId: 'root', order: 1 },
    { id: 'c', name: '应用示例', parentId: 'a', order: 0 },
  ].map(node => ({ ...node, treeId: 'tree', description: '', tags: [], createdAt: '', updatedAt: '' })),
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

  function input(name: string, rule: (typeof fields)[keyof typeof fields], value: unknown, group?: string) {
    const change = (newValue: unknown) => update(group
      ? { ...draft, [group]: { ...draft[group] as Record<string, unknown>, [name]: newValue } }
      : { ...draft, [name]: newValue }, preferences)
    return <label className="theme-field" key={name}><span>{rule.label}</span>
      {rule.type === 'select' ? <select value={String(value)} onChange={event => change(rule.numeric ? Number(event.target.value) : event.target.value)}>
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
        {Object.entries(fields).map(([key, rule]) => input(key, rule, draft[key]))}
        <label className="theme-field">界面外观<select value={preferences.appearance} onChange={event => update(draft, { ...preferences,
          appearance: event.target.value === 'dark' ? 'dark' : 'light' })}><option value="light">浅色</option><option value="dark">深色</option></select></label>
        <label className="theme-field">默认布局<select value={preferences.layout} onChange={event => update(draft, { ...preferences, layout: event.target.value as Direction })}>
          {Object.entries(layoutNames).map(([id, label]) => <option key={id} value={id}>{label}</option>)}</select></label>
        <label className="theme-field">默认展开层级<input className="input" type="number" min={0} max={20} required
          value={preferences.expandDepth} onChange={event => update(draft, { ...preferences, expandDepth: Number(event.target.value) })} /></label>
      </div>
      {Object.entries(groups).map(([key, group]) => <details className="theme-section" key={key}>
        <summary>{group.label}</summary><div className="theme-fields">{Object.entries(group.fields).map(([name, rule]) =>
          input(name, rule, (draft[key] as Record<string, unknown>)[name], key))}</div>
      </details>)}
      {error && <p className="inline-error">{error}</p>}
    </>}
  </div>
}

export function BackupList({ backups }: { backups: Backup[] }) {
  const kinds = { auto: '自动备份', manual: '手动备份', protected: '操作前备份' }
  return <div className="backup-list">
    {backups.length ? backups.map((backup, index) => <label key={backup.path} className="backup-row" title={backup.path}>
      <input name="backup" type="radio" value={backup.path} disabled={!backup.valid} defaultChecked={index === backups.findIndex(b => b.valid)} />
      <span><strong>{kinds[backup.kind]}</strong><small>{backup.createdAt ? new Date(backup.createdAt).toLocaleString('zh-CN') : backup.path}</small></span>
      <small>{backup.valid ? '数据版本 ' + backup.dataVersion : backup.error ?? '身份不符'}</small>
    </label>) : <p className="muted">此工作区还没有备份。</p>}
  </div>
}
