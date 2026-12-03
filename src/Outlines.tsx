import { useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { ChevronDown, ChevronRight, ListTree } from 'lucide-react'
import { MathText } from './formula'
import { visibleNodes } from './layout'
import { nodePath, type Id, type Index, type Parent } from './model'
import { parseOutline } from './outline'

export function PasteOutline({ parent, names }: { parent: string; names?: Set<string> }) {
  const [text, setText] = useState('')
  const [limit, setLimit] = useState(80)
  const input = useRef<HTMLTextAreaElement>(null)
  const { rows, error } = useMemo(() => parseOutline(text, names), [text, names])
  useLayoutEffect(() => { input.current?.setCustomValidity(error ?? '') }, [error])
  return <div className="paste-outline">
    <label className="field"><span>添加到「{parent}」的缩进大纲</span>
      <textarea name="outline" ref={input} className="input" rows={7} required autoFocus value={text}
        aria-invalid={!!error} aria-describedby="outline-help" onChange={event => { setText(event.target.value); setLimit(80) }}
        placeholder={'概念\n  定义\n  示例\n练习'} />
      <small id="outline-help">每行一个节点，以空格或 Tab 缩进表示下一级。支持粘贴 Markdown 列表。</small>
    </label>
    {error && <p className="inline-error" role="alert">{error}</p>}
    {rows.length > 0 && <section aria-label="层级预览">
      <h3>层级预览 <small>{rows.length} 个节点</small></h3>
      <ol className="paste-preview">{rows.slice(0, limit).map(row => <li key={row.line} className={row.conflict ? 'conflict' : undefined}>
        <small>{row.line}</small><span style={{ paddingInlineStart: Math.min(row.depth, 16) * 14 }}>
          <MathText text={row.name} maxWidth={200} />{row.conflict && <strong>同级重名</strong>}
        </span>
      </li>)}</ol>
      {rows.length > limit && <button type="button" className="text-button" onClick={() => setLimit(limit + 80)}>显示后续节点</button>}
    </section>}
  </div>
}

const rowHeight = 32

function OutlineRows({ index, root, selected, locate }: { index: Index; root: Id; selected: Parent; locate(id: Id): void }) {
  const list = useRef<HTMLDivElement>(null)
  const [folded, setFolded] = useState<Id[]>([])
  const [cursor, setCursor] = useState(selected ?? root)
  const [scroll, setScroll] = useState(0)
  const [height, setHeight] = useState(0)
  const rows = useMemo(() => visibleNodes(index, root, folded), [index, root, folded])
  const positions = useMemo(() => new Map(rows.map((row, i) => [row.node.id, i])), [rows])
  useLayoutEffect(() => {
    const element = list.current!
    const measure = () => setHeight(element.clientHeight)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [])
  useLayoutEffect(() => {
    if (!selected) return
    const path = new Set(nodePath(index, selected).slice(0, -1).map(node => node.id))
    setFolded(old => old.some(id => path.has(id)) ? old.filter(id => !path.has(id)) : old)
    setCursor(selected)
  }, [index, selected])
  useLayoutEffect(() => {
    const position = positions.get(cursor)
    const element = list.current
    if (position === undefined || !element || !height) return
    const top = position * rowHeight
    if (top < element.scrollTop) element.scrollTop = top
    else if (top + rowHeight > element.scrollTop + height) element.scrollTop = top + rowHeight - height
    setScroll(element.scrollTop)
  }, [positions, cursor, height])

  function toggle(id: Id) {
    setCursor(id)
    setFolded(old => old.includes(id) ? old.filter(entry => entry !== id) : [...old, id])
  }
  function navigate(event: KeyboardEvent<HTMLDivElement>) {
    const pos = positions.get(cursor) ?? 0
    const row = rows[pos]
    if (!row || event.altKey || event.ctrlKey || event.metaKey) return
    const children = index.children.get(row.node.id)
    switch (event.key) {
      case 'ArrowDown': setCursor(rows[Math.min(rows.length - 1, pos + 1)].node.id); break
      case 'ArrowUp': setCursor(rows[Math.max(0, pos - 1)].node.id); break
      case 'Home': setCursor(root); break
      case 'End': setCursor(rows[rows.length - 1].node.id); break
      case 'ArrowLeft':
        if (row.children.length) toggle(row.node.id)
        else if (row.node.parentId) setCursor(row.node.parentId)
        break
      case 'ArrowRight':
        if (children?.length && !row.children.length) toggle(row.node.id)
        else if (row.children.length) setCursor(row.children[0])
        break
      case 'Enter': case ' ': locate(row.node.id); break
      default: return
    }
    event.preventDefault()
    event.stopPropagation()
  }
  const start = Math.max(0, Math.floor(scroll / rowHeight) - 4)
  const end = Math.ceil((scroll + height) / rowHeight) + 4
  const activeRow = positions.get(cursor) ?? -1
  return <div className="outline-tree" aria-label="大纲节点" role="tree" ref={list} tabIndex={0}
    aria-activedescendant={activeRow >= start && activeRow < end ? 'outline-' + cursor : undefined}
    onScroll={event => setScroll(event.currentTarget.scrollTop)} onKeyDown={navigate}>
    <div role="none" style={{ height: rows.length * rowHeight, position: 'relative' }}>
      {rows.slice(start, end).map(({ node, depth, children }, i) => {
        const branch = index.children.has(node.id)
        return <div role="treeitem" key={node.id} id={'outline-' + node.id} aria-label={node.name} title={node.name}
          aria-level={depth + 1} aria-selected={node.id === selected} aria-expanded={branch ? !!children.length : undefined}
          className={'outline-row' + (node.id === cursor ? ' cursor' : '')}
          style={{ top: (i + start) * rowHeight, height: rowHeight, paddingInlineStart: 4 + Math.min(depth, 8) * 11 }}
          onClick={() => { setCursor(node.id); locate(node.id) }}>
          {branch ? <button type="button" className="icon directory-chevron" tabIndex={-1}
            aria-label={(children.length ? '折叠大纲分支 ' : '展开大纲分支 ') + node.name} onClick={event => {
              event.stopPropagation(); toggle(node.id); list.current?.focus({ preventScroll: true })
            }}>{children.length ? <ChevronDown /> : <ChevronRight />}</button> : <span className="chevron-spacer" />}
          <span className="outline-name"><MathText text={node.name} maxWidth={125} /></span>
        </div>
      })}
    </div>
  </div>
}

export function TreeOutline({ index, root, selected, shown, toggle, locate }: {
  index: Index; root: Id; selected: Parent; shown: boolean; toggle(): void; locate(id: Id): void
}) {
  return <section className={'tree-outline' + (shown ? ' open' : '')} data-focus="outline">
    <button type="button" className="outline-heading" onClick={toggle} aria-expanded={shown}>
      <ListTree size={16} />当前树大纲<span className="spacer" />{shown ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
    </button>
    {shown && <OutlineRows index={index} root={root} selected={selected} locate={locate} />}
  </section>
}
