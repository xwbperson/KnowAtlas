import { useEffect, useLayoutEffect, useMemo, useRef, useState, type DragEvent, type MouseEvent } from 'react'
import { BookOpen, ChevronDown, ChevronRight, CircleHelp, Folder, GitFork, Plus, Search, X } from 'lucide-react'
import { MathText } from './formula'
import { countMastery, type Mastery } from './mastery'
import { MasteryDistribution, MasteryPicker } from './MasteryControls'
import { descendants, directoryPath, nodePath, type Id, type Index, type Item, type Kind, type Node, type Parent, type Target } from './model'
import type { Controller } from './controller'
import type { View } from './store'
import type { Theme } from './theme'

type MasteryColors = Theme['mastery']['colors']

const DIRECTORY_DRAG = 'application/x-knowatlas-directory'
export function Directory({ index, view, pick, toggle, context, move }: {
  index: Index; view: View; pick(id: Parent): void; toggle(id: Id): void
  context(event: MouseEvent, item?: Item): void; move(item: Item, parent: Parent, after?: Parent): void
}) {
  const opened = new Set(view.openFolders)
  const [highlight, setHighlight] = useState<{ id: Parent; mode: 'child' | 'before' | 'invalid' }>()
  const dragged = useRef<Item | undefined>(undefined)
  const rows: { item: Item; depth: number }[] = []
  const remaining = (index.directory.get(null) ?? []).slice().reverse().map(item => ({ item, depth: 0 }))
  while (remaining.length) {
    const row = remaining.pop()!
    rows.push(row)
    if (row.item.kind === 'folder' && opened.has(row.item.id)) {
      for (const child of (index.directory.get(row.item.id) ?? []).slice().reverse()) remaining.push({ item: child, depth: row.depth + 1 })
    }
  }

  function plan(event: DragEvent, item?: Item) {
    const source = dragged.current
    if (!source || !event.dataTransfer.types.includes(DIRECTORY_DRAG)) return
    const box = event.currentTarget.getBoundingClientRect()
    const before = !!item && (event.clientY - box.top < box.height * 0.28 || item.kind === 'tree')
    const parent = item ? before ? item.parentId : item.id : null
    const siblings = (index.directory.get(parent) ?? []).filter(child => child.id !== source.id)
    const after = before ? siblings[siblings.findIndex(child => child.id === item!.id) - 1]?.id ?? null : undefined
    const invalid = source.id === item?.id || directoryPath(index, parent).some(ancestor => ancestor.id === source.id)
      || siblings.some(sibling => sibling.kind === source.kind && sibling.name === source.name)
    return { source, parent, after, mode: invalid ? 'invalid' as const : before ? 'before' as const : 'child' as const }
  }
  function handlers(item?: Item) {
    return {
      onDragOver: (event: DragEvent) => {
        const destination = plan(event, item)
        if (!destination) return
        event.preventDefault()
        event.dataTransfer.dropEffect = destination.mode === 'invalid' ? 'none' : 'move'
        const id = item?.id ?? null
        if (highlight?.id !== id || highlight.mode !== destination.mode) setHighlight({ id, mode: destination.mode })
      },
      onDragLeave: (event: DragEvent) => {
        if (!event.currentTarget.contains(event.relatedTarget as globalThis.Node)) setHighlight(undefined)
      },
      onDrop: (event: DragEvent) => {
        event.preventDefault()
        const destination = plan(event, item)
        if (destination && destination.mode !== 'invalid') move(destination.source, destination.parent, destination.after)
        dragged.current = undefined
        setHighlight(undefined)
      },
    }
  }

  return <nav className="directory-list" aria-label="知识目录" data-focus="directory" onContextMenu={event => context(event)}>
    <button className={'directory-root' + (!view.tree && !view.folder ? ' current' : '')} onClick={() => pick(null)}
      data-drop={highlight?.id === null ? highlight.mode : undefined} {...handlers()}>
      <BookOpen size={16} /> <span>工作区根目录</span>
    </button>
    {rows.map(({ item, depth }) => {
      const folder = item.kind === 'folder'
      const expanded = opened.has(item.id)
      const current = (folder ? !view.tree && view.folder === item.id : view.tree === item.id)
      return <div className={'directory-row' + (current ? ' current' : '')} key={item.id}
        style={{ paddingInlineStart: 10 + Math.min(depth, 12) * 14 }} data-drop={highlight?.id === item.id ? highlight.mode : undefined}
        onContextMenu={event => { event.stopPropagation(); context(event, item) }}
        {...handlers(item)}>
        {folder ? <button className="icon directory-chevron" aria-label={(expanded ? '折叠 ' : '展开 ') + item.name} aria-expanded={expanded}
          onClick={() => toggle(item.id)}>{expanded ? <ChevronDown /> : <ChevronRight />}</button> : <span className="chevron-spacer" />}
        <button className="directory-entry" aria-current={current ? 'page' : undefined} title={item.name}
          onClick={() => pick(item.id)} onDoubleClick={() => { if (folder) toggle(item.id) }} draggable
          onDragStart={event => { dragged.current = item; event.dataTransfer.effectAllowed = 'move'; event.dataTransfer.setData(DIRECTORY_DRAG, item.id) }}
          onDragEnd={() => { dragged.current = undefined; setHighlight(undefined) }}>
          {folder ? <Folder size={16} /> : <GitFork size={16} />}
          <span>{folder ? item.name : <MathText text={item.name} maxWidth={160} />}</span>
        </button>
      </div>
    })}
  </nav>
}

function DescriptionEditor({ id, value, controller }: { id: Id; value: string; controller: Controller }) {
  const field = useRef<HTMLTextAreaElement>(null)
  const initial = useRef(value)
  const composing = useRef(false)
  function composition(active: boolean) {
    composing.current = active
    controller.compose('description', id, active)
  }
  useLayoutEffect(() => {
    // External edits and undo may replace the text. During composition WebView owns
    // the input range, including while an unrelated view or backup update renders.
    const element = field.current
    if (element && !composing.current && element.value !== value) element.value = value
  }, [value])
  return <textarea ref={field} id="node-description" className="input" autoFocus rows={6} defaultValue={initial.current}
    placeholder="记录要点、例子或公式" onCompositionStart={() => composition(true)} onCompositionEnd={() => composition(false)}
    onChange={event => {
      if ((event.nativeEvent as InputEvent).isComposing && !composing.current) composition(true)
      controller.updateDraft('description', id, event.currentTarget.value)
    }}
    onBlur={() => void controller.finishEditing()} />
}

export function Inspector({ node, index, controller, selection, colors, changeMastery }: {
  node?: Node; index: Index; controller: Controller; selection: Parent; colors: MasteryColors
  changeMastery(id: Id, value: Mastery): void
}) {
  const [editing, setEditing] = useState(false)
  const [tag, setTag] = useState('')
  const [details, setDetails] = useState(false)
  const [nameEditing, setNameEditing] = useState(false)
  const nameInput = useRef<HTMLInputElement>(null)
  useEffect(() => { setEditing(false); setTag(''); setDetails(false); setNameEditing(false) }, [selection])
  useEffect(() => { if (nameEditing) nameInput.current?.select() }, [nameEditing])
  if (!node) return <div className="inspector-empty"><GitFork size={24} /><p>选中画布中的节点，即可查看和编辑属性。</p></div>
  const description = controller.getDraft('description', node.id, node.description)
  const tags = controller.getTags(node)
  const labels = [...index.labels.keys()].filter(label => !tags.includes(label)).sort((a, b) => a.localeCompare(b, 'zh-CN'))
  const finishName = () => {
    void controller.finishEditing().then(result => { if (result) setNameEditing(false) })
  }
  return <div className="inspector-content">
    <div className="field">
      <label htmlFor="node-name">名称</label>
      {nameEditing ? <input id="node-name" ref={nameInput} className="input" value={controller.getDraft('name', node.id, node.name)}
        onChange={event => controller.updateDraft('name', node.id, event.target.value)}
        onCompositionStart={() => controller.compose('name', node.id, true)} onCompositionEnd={() => controller.compose('name', node.id, false)}
        onBlur={finishName}
        onKeyDown={event => {
          if (event.nativeEvent.isComposing || event.keyCode === 229) return
          if (event.key === 'Enter') { event.preventDefault(); finishName() }
          if (event.key === 'Escape') { event.preventDefault(); controller.discard('name', node.id); setNameEditing(false) }
        }} /> : <button id="node-name" className="inspector-name" onClick={() => setNameEditing(true)} title="编辑名称"><MathText text={node.name} /></button>}
    </div>
    <div className="field">
      <div className="label-row"><label htmlFor={editing ? 'node-description' : 'description-preview'}>说明</label>
        <button className="text-button" onClick={() => {
          if (editing) void controller.finishEditing().then(done => { if (done) setEditing(false) })
          else setEditing(true)
        }}>{editing ? '预览' : '编辑'}</button>
      </div>
      {editing ? <DescriptionEditor key={node.id} id={node.id} value={description} controller={controller} />
        : <div id="description-preview" className={'description' + (description ? '' : ' empty-description')}>
          {description ? <MathText text={description} blocks /> : '还没有说明'}
        </div>}
      {editing && <small className="help-line"><CircleHelp size={13} /> <span>用 $…$ 写行内公式，$$…$$ 写独立公式。</span></small>}
    </div>
    <div className="field">
      <label htmlFor="node-tag">标签</label>
      {!!tags.length && <div className="tags">
        {tags.map(label => <span className="tag" key={label}>{label}<button className="icon" title={'移除标签 ' + label}
          aria-label={'移除标签 ' + label} onClick={() => controller.updateTag(node, label, true)}><X /></button></span>)}
      </div>}
      <form className="form-row" onSubmit={event => {
        event.preventDefault()
        if (tag.trim() && controller.updateTag(node, tag)) setTag('')
      }}>
        <input id="node-tag" className="input" value={tag} onChange={event => setTag(event.target.value)} list="known-tags" placeholder="输入或选择标签"
          onCompositionStart={() => controller.compose('tags', node.id, true)} onCompositionEnd={() => controller.compose('tags', node.id, false)}
          onKeyDown={event => {
            if (event.key === 'Enter' && (event.nativeEvent.isComposing || event.keyCode === 229)) event.preventDefault()
          }} />
        <datalist id="known-tags">{labels.map(label => <option key={label} value={label} />)}</datalist>
        <button className="icon border" type="submit" title="添加标签" aria-label="添加标签"><Plus /></button>
      </form>
    </div>
    <div className="field">
      <span>掌握程度</span>
      <MasteryPicker key={node.id} value={node.mastery} colors={colors} change={value => changeMastery(node.id, value)} />
    </div>
    <button className="text-button details" onClick={() => setDetails(!details)} aria-expanded={details}>
      {details ? <ChevronDown size={14} /> : <ChevronRight size={14} />} 节点详情
    </button>
    {details && <dl className="metadata">
      <dt>创建</dt><dd>{new Date(node.createdAt).toLocaleString('zh-CN')}</dd>
      <dt>修改</dt><dd>{new Date(node.updatedAt).toLocaleString('zh-CN')}</dd>
    </dl>}
  </div>
}

function matchedSnippet(text: string, query: string) {
  const offset = text.toLocaleLowerCase().indexOf(query)
  if (offset < 0) return ''
  return (offset > 28 ? '…' : '') + text.slice(Math.max(0, offset - 28), offset + query.length + 54)
    + (offset + query.length + 54 < text.length ? '…' : '')
}

function searchSnippet(node: Node | undefined, query: string) {
  if (!node) return ''
  const tags = node.tags.join(' · ')
  return query ? matchedSnippet(node.description, query) || matchedSnippet(tags, query) : tags
}

export function SearchPanel({ index, view, go }: { index: Index; view: View; go(target: Target): void }) {
  const [query, setQuery] = useState('')
  const [committed, setCommitted] = useState('')
  const [tag, setTag] = useState('')
  const [scope, setScope] = useState('workspace')
  const [limit, setLimit] = useState(50)
  const input = useRef<HTMLInputElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const nextResult = useRef<'open' | number | null>(null)
  useEffect(() => {
    const timer = setTimeout(() => setCommitted(query.trim().toLocaleLowerCase()), 170)
    return () => clearTimeout(timer)
  }, [query])
  useEffect(() => { setLimit(50) }, [committed, tag, scope])
  const selectedFolder = view.tree ? index.items.get(view.tree)?.parentId ?? null : view.folder
  const matches = useMemo(() => {
    if (!committed && !tag) return []
    const inFolder = scope === 'folder' && selectedFolder ? new Set([selectedFolder, ...descendants(index.directory, selectedFolder).map(item => item.id)]) : null
    const inTree = scope === 'tree' ? view.tree : null
    const canSee = (id: Id) => (!inFolder || inFolder.has(id)) && (scope !== 'tree' || inTree === id)
    const rankTitle = (name: string) => {
      const title = name.toLocaleLowerCase()
      if (title === committed) return 0
      if (title.startsWith(committed)) return 1
      return title.includes(committed) ? 2 : -1
    }
    const ranked: Target[][] = [[], [], [], []]
    if (!tag) {
      for (const item of index.items.values()) {
        if (!canSee(item.id)) continue
        const rank = rankTitle(item.name)
        if (rank >= 0) ranked[rank].push({ type: item.kind, id: item.id })
      }
    }
    for (const node of index.nodes.values()) {
      if (!canSee(node.treeId) || (tag && !node.tags.includes(tag))) continue
      const rank = committed ? rankTitle(node.name) : -1
      if (rank >= 0) {
        // A tree and its root share one title. Root-only matches still open the node.
        if (!tag && index.items.get(node.treeId)?.rootId === node.id) continue
        ranked[rank].push({ type: 'node', id: node.id })
      } else if (!committed || node.description.toLocaleLowerCase().includes(committed)
        || node.tags.some(value => value.toLocaleLowerCase().includes(committed))) {
        ranked[3].push({ type: 'node', id: node.id })
      }
    }
    return ranked.flat()
  }, [index, selectedFolder, view.tree, scope, committed, tag])
  const rows = useMemo(() => matches.slice(0, limit).map(target => {
    if (target.type !== 'node') {
      const item = index.items.get(target.id)!
      const root = item.rootId ? index.nodes.get(item.rootId) : undefined
      return { target, name: item.name, path: directoryPath(index, item.parentId).map(item => item.name).join(' / '),
        snippet: searchSnippet(root, committed) }
    }
    const node = index.nodes.get(target.id)!
    const tree = index.items.get(node.treeId)!
    const folders = directoryPath(index, tree.parentId).map(item => item.name)
    const branch = nodePath(index, node.id).slice(0, -1).map(node => node.name)
    return { target, name: node.name, path: [...folders, ...(branch.length ? branch : [tree.name])].join(' / '),
      snippet: searchSnippet(node, committed) }
  }), [index, matches, limit, committed])
  function focusResult(row: number) {
    list.current?.querySelectorAll<HTMLButtonElement>('.result')[row]?.focus()
  }
  useEffect(() => {
    const action = nextResult.current
    nextResult.current = null
    if (action === 'open' && matches[0]) go(matches[0])
    else if (typeof action === 'number') focusResult(action)
  }, [matches, limit, go])
  return <div className="search-panel">
    <label className="search-field"><Search size={18} /><input ref={input} autoFocus value={query} onChange={event => setQuery(event.target.value)}
      placeholder="搜索名称、说明或标签" aria-label="搜索关键词" onKeyDown={event => {
        if (event.key !== 'Enter' && event.key !== 'ArrowDown') return
        if (event.nativeEvent.isComposing || event.keyCode === 229) return
        event.preventDefault()
        const keyword = query.trim().toLocaleLowerCase()
        if (keyword !== committed) {
          nextResult.current = event.key === 'Enter' ? 'open' : 0
          setCommitted(keyword)
        } else if (event.key === 'ArrowDown') focusResult(0)
        else if (matches[0]) go(matches[0])
      }} />
      {query && <button type="button" className="icon" onClick={() => setQuery('')} title="清除关键词" aria-label="清除关键词"><X /></button>}
    </label>
    <div className="form-row">
      <label>范围 <select value={scope} onChange={event => setScope(event.target.value)}>
        <option value="workspace">工作区</option><option value="folder">当前文件夹</option>
        <option value="tree" disabled={!view.tree}>当前知识树</option>
      </select></label>
      <label>标签 <select value={tag} onChange={event => setTag(event.target.value)}>
        <option value="">全部标签</option>
        {[...index.labels.keys()].sort((a, b) => a.localeCompare(b, 'zh-CN')).map(label => <option key={label}>{label}</option>)}
      </select></label>
    </div>
    <div className="search-summary"><span className="results-count" aria-live="polite">{committed || tag ? matches.length + ' 条结果' : '输入关键词或选择标签'}</span>
      {!!matches.length && <small><kbd>↑</kbd><kbd>↓</kbd> 选择　<kbd>Enter</kbd> 打开</small>}</div>
    <div className="results-list" ref={list}>
      {rows.map(({ target, name, path, snippet }, row) => <button key={target.type + target.id} type="button"
        className="result" onClick={() => go(target)} onKeyDown={event => {
          if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
          event.preventDefault()
          const next = row + (event.key === 'ArrowDown' ? 1 : -1)
          if (next < 0) input.current?.focus()
          else if (next < Math.min(matches.length, limit)) focusResult(next)
          else if (next < matches.length) { nextResult.current = next; setLimit(limit + 50) }
        }}>
        <span className="result-kind">{target.type === 'folder' ? '文件夹' : target.type === 'tree' ? '知识树' : '节点'}</span>
        <span className="result-name">{target.type === 'folder' ? name : <MathText text={name} />}</span>
        <small>{path || '工作区根目录'}</small>
        {snippet && <small className="result-snippet"><MathText text={snippet} /></small>}
      </button>)}
      {(committed || tag) && !matches.length && <p className="muted">当前范围内没有匹配项。可以清除关键词或标签后再搜索。</p>}
    </div>
    {matches.length > limit && <button type="button" className="button" onClick={() => setLimit(limit + 50)}>显示后续结果</button>}
  </div>
}

export function folderCounts(index: Index, id: Parent) {
  const entries = id ? descendants(index.directory, id) : [...index.items.values()]
  const trees = entries.filter(entry => entry.kind === 'tree')
  return { folders: entries.length - trees.length, trees: trees.length,
    nodes: trees.reduce((count, tree) => count + Math.max(0, (index.byTree.get(tree.id)?.length ?? 0) - 1), 0) }
}

export function FolderPage({ index, id, name, colors, pick, create }: {
  index: Index; id: Parent; name: string; colors: MasteryColors; pick(id: Id): void; create(kind: Kind): void
}) {
  const rows = index.directory.get(id) ?? []
  const counts = useMemo(() => folderCounts(index, id), [index, id])
  const mastery = useMemo(() => id
    ? countMastery(descendants(index.directory, id).flatMap(item => index.byTree.get(item.id) ?? []))
    : countMastery(index.nodes.values()), [index, id])
  return <section className="folder-page">
    <div className="folder-intro">
      <div className="section-mark"><Folder size={24} /></div>
      <h1>{name}</h1>
      <p>{counts.folders} 个文件夹 · {counts.trees} 棵知识树 · {counts.nodes} 个知识节点</p>
      <div className="form-row"><button className="button primary" onClick={() => create('tree')}><Plus size={16} /> 新建知识树</button>
        <button className="button" onClick={() => create('folder')}>新建文件夹</button></div>
    </div>
    <details className="folder-mastery">
      <summary>掌握程度分布</summary>
      <MasteryDistribution counts={mastery} colors={colors} />
    </details>
    {rows.length ? <div className="folder-rows">
      {rows.map(item => <button className="folder-row" key={item.id} onClick={() => pick(item.id)}>
        {item.kind === 'folder' ? <Folder size={20} /> : <GitFork size={20} />}
        <span>{item.kind === 'folder' ? item.name : <MathText text={item.name} />}</span>
        <small>{item.kind === 'folder' ? (index.directory.get(item.id)?.length ?? 0) + ' 个直接条目'
          : Math.max(0, (index.byTree.get(item.id)?.length ?? 0) - 1) + ' 个节点'}</small>
        <ChevronRight size={15} />
      </button>)}
    </div> : <p className="empty-hint">从一棵知识树开始，为已经掌握的知识建立索引。</p>}
  </section>
}

export function Overview({ index, go, colors, tree, node }: {
  index: Index; go(id: Parent): void; colors: MasteryColors; tree: Parent; node?: Id
}) {
  const [scope, setScope] = useState('workspace')
  const mastery = useMemo(() => {
    if (scope === 'tree' && tree) return countMastery(index.byTree.get(tree) ?? [])
    const branch = scope === 'branch' && node ? index.nodes.get(node) : undefined
    if (branch) return countMastery([branch, ...descendants(index.children, branch.id)])
    return countMastery(index.nodes.values())
  }, [index, node, scope, tree])
  const counts = folderCounts(index, null)
  const top = index.directory.get(null) ?? []
  const unfiled = top.filter(item => item.kind === 'tree')
    .reduce((total, tree) => total + Math.max(0, (index.byTree.get(tree.id)?.length ?? 0) - 1), 0)
  const groups = top.filter(item => item.kind === 'folder').map(item => ({ name: item.name, id: item.id as Parent, count: folderCounts(index, item.id).nodes }))
  groups.push({ name: '未分类', id: null, count: unfiled })
  const labels = [...index.labels.entries()].sort((a, b) => b[1] - a[1])
  return <div className="overview">
    <div className="metrics">{[['知识节点', counts.nodes], ['知识树', counts.trees], ['文件夹', counts.folders]].map(([label, count]) =>
      <div key={label}><strong>{count}</strong><span>{label}</span></div>)}</div>
    <div className="mastery-heading">
      <h3>掌握程度分布</h3>
      <select aria-label="掌握程度统计范围" value={scope} onChange={event => setScope(event.target.value)}>
        <option value="workspace">整个工作区</option>
        {tree && <option value="tree">当前知识树</option>}
        {node && <option value="branch">选中节点子树</option>}
      </select>
    </div>
    <MasteryDistribution counts={mastery} colors={colors} />
    <h3>领域分布</h3>
    {groups.map(group => <button className="stat-row" type="button" key={group.id ?? 'unfiled'} onClick={() => go(group.id)}>
      <span>{group.name}</span><meter min={0} max={Math.max(1, counts.nodes)} value={group.count} /><strong>{group.count}</strong>
    </button>)}
    <h3>标签分布</h3>
    {labels.length ? <div className="tags">{labels.map(([label, count]) => <span className="tag" key={label}>{label} · {count}</span>)}</div>
      : <p className="muted">还没有使用标签。</p>}
  </div>
}
