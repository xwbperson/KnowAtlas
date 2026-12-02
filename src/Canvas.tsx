import { forwardRef, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState,
  type CSSProperties, type DragEvent, type MouseEvent, type PointerEvent } from 'react'
import { LocateFixed, Map as MapIcon, Maximize, Minus, Plus } from 'lucide-react'
import { CanvasNodes, type DropMark } from './CanvasNodes'
import { MasteryFilterControl } from './MasteryControls'
import { matchMastery, type Mastery } from './mastery'
import { Minimap } from './Minimap'
import { edgePath, layout, visibleNodes, type Size } from './layout'
import { descendants, nodePath, type Direction, type Id, type Index, type Node, type Parent } from './model'
import { layoutNames, type TreeView, type Viewport } from './store'
import { canvasFocusColor, type Theme } from './theme'

const clamp = (scale: number) => Math.min(4, Math.max(0.1, scale))
export interface CanvasActions {
  center(id: Id): void
  reveal(id: Id): void
  reset(): void
  step(direction: string): Id | undefined
  focus(id?: Id): void
}
interface Props {
  index: Index
  root: Id
  view: TreeView
  theme: Theme
  update(partial: Partial<TreeView>): void
  select(id: Id | null): void
  rename(id: Id): void
  toggle(id: Id): void
  context(event: MouseEvent, id: Id | null): void
  drop(id: Id, parent: Id, after?: Parent): void
  note(text: string): void
  minimap?: { shown: boolean; toggle(): void }
  masteryFilter?: { values: readonly Mastery[]; change(values: Mastery[]): void }
  preview?: boolean
}

const GRAPH_DRAG = 'application/x-knowatlas-node'
const nodeElement = (target: EventTarget | null) => target instanceof Element ? target.closest<HTMLElement>('.map-node') : null
function offsetIntoView(start: number, length: number, low: number, high: number) {
  if (length >= high - low) return (low + high - length) / 2 - start
  return Math.max(low - start, Math.min(0, high - start - length))
}

export const Canvas = forwardRef<CanvasActions, Props>(function Canvas(props, ref) {
  const { index, root, view, theme } = props
  const region = useRef<HTMLDivElement>(null)
  const controls = useRef<HTMLDivElement>(null)
  const sizes = useRef(new Map<Id, Size>())
  const boxes = useRef(new Map<Id, HTMLElement>())
  const sizeObserver = useRef<ResizeObserver | null>(null)
  const awaitingLayout = useRef(false)
  const [measurement, setMeasurement] = useState(0)
  const [portSize, setPortSize] = useState({ width: 0, height: 0 })
  const [transient, setTransient] = useState<Viewport>()
  const [drag, setDrag] = useState<DropMark>()
  const [located, setLocated] = useState<Id>()
  const locationTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const held = useRef<{ x: number; y: number; start: Viewport; id: number; moved: boolean } | undefined>(undefined)
  const nodeDrag = useRef<Id | undefined>(undefined)
  const anchor = useRef<{ id: Id; x: number; y: number } | undefined>(undefined)
  const rendered = useMemo(() => visibleNodes(index, root, view.collapsed), [index, root, view.collapsed])
  const collapsed = useMemo(() => new Set(view.collapsed), [view.collapsed])
  const treeId = index.nodes.get(root)!.treeId
  const filterValues = props.masteryFilter?.values
  const masteryFilter = useMemo(() => filterValues ? matchMastery(index, treeId, filterValues) : undefined, [index, treeId, filterValues])
  const branchWeights = useMemo(() => view.layout === 'both'
    ? new Map((index.children.get(root) ?? []).map(child => [child.id, 1 + descendants(index.children, child.id).length]))
    : undefined, [index, root, view.layout])
  const graph = useMemo(() => layout(rendered, sizes.current, view.layout, theme.layout.layerGap, theme.layout.siblingGap, branchWeights),
    [rendered, measurement, view.layout, theme, branchWeights])
  const bounds = graph.bounds
  const paths = useMemo(() => new Map(graph.edges.map(edge =>
    [edge.child, edgePath(edge.start, edge.end, edge.vertical, theme.edge.type)])), [graph, theme.edge.type])
  const ink = useMemo(() => [...paths.values()].join(' '), [paths])
  const filteredInk = useMemo(() => {
    if (!masteryFilter) return undefined
    const normal: string[] = [], dimmed: string[] = []
    for (const [id, path] of paths) {
      if (masteryFilter.matches.has(id) || masteryFilter.ancestors.has(id)) normal.push(path)
      else dimmed.push(path)
    }
    return { normal: normal.join(' '), dimmed: dimmed.join(' ') }
  }, [masteryFilter, paths])
  const trail = useMemo(() => props.preview ? '' : nodePath(index, view.selected).map(node => paths.get(node.id)).filter(Boolean).join(' '),
    [index, paths, view.selected, props.preview])
  const previewScale = clamp(Math.min(1, (portSize.width - 36) / Math.max(1, bounds.width), (portSize.height - 30) / Math.max(1, bounds.height)))
  const port = props.preview ? { scale: previewScale,
    x: portSize.width / 2 - (bounds.x + bounds.width / 2) * previewScale,
    y: portSize.height / 2 - (bounds.y + bounds.height / 2) * previewScale }
    : transient ?? view.viewport ?? { x: portSize.width / 2, y: portSize.height / 2, scale: 1 }

  useEffect(() => () => clearTimeout(locationTimer.current), [])
  useLayoutEffect(() => {
    const element = region.current
    if (!element) return
    const measure = () => {
      const width = element.clientWidth, height = element.clientHeight
      setPortSize(old => old.width === width && old.height === height ? old : { width, height })
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [])
  const register = useCallback((id: Id, box: HTMLDivElement | null) => {
    const previous = boxes.current.get(id)
    if (previous) sizeObserver.current?.unobserve(previous)
    if (box) {
      boxes.current.set(id, box)
      sizeObserver.current?.observe(box, { box: 'border-box' })
    } else boxes.current.delete(id)
  }, [])
  const updateSize = useCallback((box: HTMLElement) => {
    const id = box.dataset.nodeId!
    const old = sizes.current.get(id)
    const width = box.offsetWidth, height = box.offsetHeight
    if (width === old?.width && height === old?.height) return false
    sizes.current.set(id, { width, height })
    return true
  }, [])
  useLayoutEffect(() => {
    const observer = new ResizeObserver(entries => {
      let changed = false
      for (const entry of entries) if (updateSize(entry.target as HTMLElement)) changed = true
      if (changed) setMeasurement(version => version + 1)
    })
    sizeObserver.current = observer
    for (const box of boxes.current.values()) observer.observe(box, { box: 'border-box' })
    return () => { sizeObserver.current = null; observer.disconnect() }
  }, [updateSize])
  useLayoutEffect(() => {
    let changed = false
    for (const box of boxes.current.values()) if (updateSize(box)) changed = true
    awaitingLayout.current = changed
    if (changed) setMeasurement(version => version + 1)
  }, [rendered, view.layout, theme])
  useLayoutEffect(() => {
    if (awaitingLayout.current) { awaitingLayout.current = false; return }
    if (!anchor.current) return
    const { id, x, y } = anchor.current
    const node = graph.nodes.get(id)
    if (node) props.update({ viewport: { ...port, x: x - (node.x + node.width / 2) * port.scale, y: y - (node.y + node.height / 2) * port.scale } })
    anchor.current = undefined
  }, [graph])

  const remember = (id: Id) => {
    const box = graph.nodes.get(id)
    if (box) anchor.current = { id, x: (box.x + box.width / 2) * port.scale + port.x, y: (box.y + box.height / 2) * port.scale + port.y }
  }
  const zoom = (scale: number, x = portSize.width / 2, y = portSize.height / 2) => {
    const ratio = clamp(scale) / port.scale
    props.update({ viewport: { x: x - (x - port.x) * ratio, y: y - (y - port.y) * ratio, scale: clamp(scale) } })
  }
  const center = (id: Id) => {
    const box = graph.nodes.get(id)
    if (!box) return
    if (masteryFilter && !masteryFilter.matches.has(id)) {
      setLocated(id)
      clearTimeout(locationTimer.current)
      locationTimer.current = setTimeout(() => setLocated(undefined), 1350)
    }
    props.update({ viewport: { ...port, x: portSize.width / 2 - (box.x + box.width / 2) * port.scale,
      y: portSize.height / 2 - (box.y + box.height / 2) * port.scale } })
  }
  const reveal = (id: Id) => {
    const box = graph.nodes.get(id)
    if (!box || !region.current) return
    const padding = 16
    const width = box.width * port.scale, height = box.height * port.scale
    const x = box.x * port.scale + port.x, y = box.y * port.scale + port.y
    const dx = offsetIntoView(x, width, padding, portSize.width - padding)
    let bottom = portSize.height - padding
    if (controls.current) {
      const frame = region.current.getBoundingClientRect()
      for (const panel of controls.current.children) {
        const obstacle = panel.getBoundingClientRect()
        if (x + dx + width >= obstacle.left - frame.left - padding && x + dx <= obstacle.right - frame.left + padding) {
          bottom = Math.min(bottom, obstacle.top - frame.top - padding)
        }
      }
    }
    const dy = offsetIntoView(y, height, padding, Math.max(bottom, padding + 1))
    if (dx || dy) props.update({ viewport: { ...port, x: port.x + dx, y: port.y + dy } })
  }
  const fit = () => {
    const b = graph.bounds
    const top = 26
    const reserved = region.current && controls.current
      ? region.current.getBoundingClientRect().bottom - controls.current.getBoundingClientRect().top + 16 : 82
    const usableHeight = Math.max(1, portSize.height - top - reserved)
    const wanted = Math.min((portSize.width - 72) / Math.max(1, b.width), usableHeight / Math.max(1, b.height), 1.5)
    const scale = clamp(wanted)
    props.update({ viewport: { scale, x: portSize.width / 2 - (b.x + b.width / 2) * scale,
      y: top + usableHeight / 2 - (b.y + b.height / 2) * scale } })
    if (wanted < 0.1) props.note('可折叠部分分支，让整棵树适应画布')
  }
  useImperativeHandle(ref, () => ({
    center, reveal, reset: () => zoom(1), focus: id => {
      const target = (id && boxes.current.get(id)?.querySelector<HTMLButtonElement>('.node-button')) || region.current
      target?.focus({ preventScroll: true })
    },
    step: key => {
      const current = graph.nodes.get(view.selected)
      if (!current) return undefined
      const vertical = key === 'ArrowUp' || key === 'ArrowDown'
      const sign = key === 'ArrowUp' || key === 'ArrowLeft' ? -1 : 1
      let candidate: Id | undefined
      let best = Infinity
      for (const [id, box] of graph.nodes) {
        const dx = box.x + box.width / 2 - current.x - current.width / 2
        const dy = box.y + box.height / 2 - current.y - current.height / 2
        const toward = (vertical ? dy : dx) * sign
        const perpendicular = Math.abs(vertical ? dx : dy)
        const distance = toward + perpendicular * 2.5
        if (toward > 3 && distance < best) { candidate = id; best = distance }
      }
      return candidate
    },
  }))

  useEffect(() => {
    const element = region.current
    if (!element || props.preview) return
    const wheel = (event: WheelEvent) => {
      if (event.target instanceof Element && event.target.closest('.canvas-controls')) return
      event.preventDefault()
      const delta = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? portSize.height : 1
      const box = element.getBoundingClientRect()
      if (event.ctrlKey) zoom(port.scale * Math.exp(-event.deltaY * delta * 0.0025), event.clientX - box.left, event.clientY - box.top)
      else props.update({ viewport: { ...port, x: port.x - (event.deltaX + (event.shiftKey ? event.deltaY : 0)) * delta,
        y: port.y - (event.shiftKey ? 0 : event.deltaY * delta) } })
    }
    element.addEventListener('wheel', wheel, { passive: false })
    return () => element.removeEventListener('wheel', wheel)
  })

  function pointerDown(event: PointerEvent<HTMLDivElement>) {
    if (props.preview || event.button !== 0 || (event.target as Element).closest('button, .canvas-controls, .map-node')) return
    region.current?.focus({ preventScroll: true })
    region.current?.setPointerCapture(event.pointerId)
    held.current = { x: event.clientX, y: event.clientY, start: port, id: event.pointerId, moved: false }
  }
  function pointerMove(event: PointerEvent<HTMLDivElement>) {
    const drag = held.current
    if (!drag || drag.id !== event.pointerId) return
    const dx = event.clientX - drag.x, dy = event.clientY - drag.y
    if (!drag.moved && Math.hypot(dx, dy) < 4) return
    drag.moved = true
    setTransient({ ...drag.start, x: drag.start.x + dx, y: drag.start.y + dy })
  }
  function pointerUp(event: PointerEvent<HTMLDivElement>) {
    const drag = held.current
    if (!drag || drag.id !== event.pointerId) return
    held.current = undefined
    if (event.type === 'pointerup') {
      if (drag.moved) props.update({ viewport: { ...drag.start, x: drag.start.x + event.clientX - drag.x, y: drag.start.y + event.clientY - drag.y } })
      else props.select(null)
    }
    setTransient(undefined)
  }

  function dropZone(event: DragEvent, node: Node, element: HTMLElement) {
    const source = nodeDrag.current
    if (!source || !event.dataTransfer.types.includes(GRAPH_DRAG)) return
    const rect = element.getBoundingClientRect()
    const before = view.layout === 'down' ? (event.clientX - rect.left) / rect.width < 0.24 : (event.clientY - rect.top) / rect.height < 0.24
    const parent = before && node.parentId ? node.parentId : node.id
    const original = index.nodes.get(source)
    const siblings = (index.children.get(parent) ?? []).filter(child => child.id !== source)
    const invalid = !original || !original.parentId || source === node.id || siblings.some(sibling => sibling.name === original.name)
      || nodePath(index, parent).some(ancestor => ancestor.id === source)
    const after = before && node.parentId ? siblings[siblings.findIndex(child => child.id === node.id) - 1]?.id ?? null : undefined
    return { source, parent, after, zone: invalid ? 'invalid' as const : before && node.parentId ? 'before' as const : 'child' as const }
  }

  const pattern = theme.canvas.pattern === 'dots'
    ? 'radial-gradient(circle, ' + theme.canvas.patternColor + ' 1px, transparent 1.4px)'
    : theme.canvas.pattern === 'grid' ? 'linear-gradient(' + theme.canvas.patternColor + ' 1px, transparent 1px), linear-gradient(90deg,' + theme.canvas.patternColor + ' 1px,transparent 1px)'
    : undefined
  const background = theme.canvas.patternSpacing * port.scale + 'px'
  const svg = { x: graph.bounds.x - 12, y: graph.bounds.y - 12, width: graph.bounds.width + 24, height: graph.bounds.height + 24 }

  return <div ref={region} data-focus="canvas" tabIndex={props.preview ? -1 : 0} aria-label="知识画布" className={'canvas' + (props.preview ? ' canvas-preview' : '')}
    style={{ '--canvas-focus': canvasFocusColor(theme.canvas.background), backgroundColor: theme.canvas.background, backgroundImage: pattern,
      backgroundSize: background + ' ' + background, backgroundPosition: port.x + 'px ' + port.y + 'px' } as CSSProperties}
    onPointerDown={pointerDown} onPointerMove={pointerMove} onPointerUp={pointerUp} onPointerCancel={pointerUp} onLostPointerCapture={pointerUp}
    onContextMenu={event => { if (!props.preview && !(event.target as Element).closest('.canvas-controls')) {
      event.preventDefault(); props.context(event, nodeElement(event.target)?.dataset.nodeId ?? null)
    } }}>
    <div className="canvas-world" style={{ transform: 'translate(' + port.x + 'px,' + port.y + 'px) scale(' + port.scale + ')' }}
      onClick={event => {
        const id = nodeElement(event.target)?.dataset.nodeId
        if (!id || props.preview) return
        if ((event.target as Element).closest('.node-fold')) { remember(id); props.toggle(id) }
        else if ((event.target as Element).closest('.node-button')) props.select(id)
      }}
      onDoubleClick={event => {
        const id = nodeElement(event.target)?.dataset.nodeId
        if (id && !props.preview && (event.target as Element).closest('.node-button')) props.rename(id)
      }}
      onDragStart={event => {
        const id = nodeElement(event.target)?.dataset.nodeId
        if (!id || id === root || props.preview) { event.preventDefault(); return }
        nodeDrag.current = id
        event.dataTransfer.setData(GRAPH_DRAG, id)
        event.dataTransfer.effectAllowed = 'move'
      }}
      onDragOver={event => {
        const element = nodeElement(event.target)
        const node = element && index.nodes.get(element.dataset.nodeId!)
        const plan = node && dropZone(event, node, element)
        if (!plan || !node) return
        event.preventDefault()
        event.dataTransfer.dropEffect = plan.zone === 'invalid' ? 'none' : 'move'
        if (drag?.id !== node.id || drag.zone !== plan.zone) setDrag({ id: node.id, zone: plan.zone })
      }}
      onDragLeave={event => {
        if (nodeElement(event.target) !== nodeElement(event.relatedTarget)) setDrag(undefined)
      }}
      onDragEnd={() => { nodeDrag.current = undefined; setDrag(undefined) }}
      onDrop={event => {
        const element = nodeElement(event.target)
        const node = element && index.nodes.get(element.dataset.nodeId!)
        const plan = node && dropZone(event, node, element)
        if (!plan) return
        event.preventDefault()
        if (plan.zone !== 'invalid') props.drop(plan.source, plan.parent, plan.after)
        nodeDrag.current = undefined
        setDrag(undefined)
      }}>
      <svg aria-hidden className="connections" style={{ left: svg.x, top: svg.y }} width={svg.width} height={svg.height}
        viewBox={[svg.x, svg.y, svg.width, svg.height].join(' ')} stroke={theme.edge.color} strokeWidth={theme.edge.width}
        strokeLinejoin="round" strokeLinecap="round" fill="none">
        {filteredInk ? <>
          {!!filteredInk.dimmed && <path d={filteredInk.dimmed} opacity=".28" />}
          {!!filteredInk.normal && <path d={filteredInk.normal} />}
        </> : <path d={ink} />}
        {trail && <path className="selection-trail" d={trail} strokeWidth={theme.edge.width + 1.5} />}
      </svg>
      <CanvasNodes rendered={rendered} graph={graph} index={index} collapsed={collapsed} direction={view.layout}
        root={root} selected={view.selected} drag={drag} preview={!!props.preview} theme={theme} register={register}
        filter={masteryFilter} located={located} />
    </div>
    {!props.preview && <div className="canvas-controls" ref={controls}>
      {masteryFilter?.matches.size === 0 && <div className="mastery-filter-empty" role="status">
        <span>无匹配的知识节点</span>
        <button type="button" className="text-button" onClick={() => props.masteryFilter?.change([])}>清空筛选</button>
      </div>}
      {props.minimap?.shown && <Minimap graph={graph} edges={ink} trail={trail} root={root} selected={view.selected} port={port} size={portSize}
        total={index.byTree.get(treeId)?.length ?? rendered.length} center={center} cancel={() => setTransient(undefined)}
        navigate={(point, commit) => {
          const next = { scale: port.scale, x: portSize.width / 2 - point.x * port.scale, y: portSize.height / 2 - point.y * port.scale }
          if (commit) { props.update({ viewport: next }); setTransient(undefined) }
          else setTransient(next)
        }} />}
      <div className="canvas-tools">
        <select title="布局方向" aria-label="布局方向" value={view.layout}
          onChange={event => { remember(view.selected || root); props.update({ layout: event.target.value as Direction }) }}>
          {Object.entries(layoutNames).map(([direction, label]) => <option key={direction} value={direction}>{label}</option>)}
        </select>
        <i />
        <button className="icon" onClick={() => center(root)} title="定位根节点" aria-label="定位根节点"><LocateFixed /></button>
        <button className="icon" onClick={fit} title="适应画布" aria-label="适应画布"><Maximize /></button>
        {props.minimap && <button className="icon minimap-toggle" aria-label="小地图" title={props.minimap.shown ? '收起小地图' : '显示小地图'}
          aria-pressed={props.minimap.shown} onClick={props.minimap.toggle}><MapIcon /></button>}
        {props.masteryFilter && <MasteryFilterControl values={props.masteryFilter.values} matched={masteryFilter?.matches.size}
          colors={theme.mastery.colors} change={props.masteryFilter.change} />}
        <i />
        <button className="icon" onClick={() => zoom(port.scale / 1.2)} title="缩小" aria-label="缩小"><Minus /></button>
        <button className="zoom" onClick={() => zoom(1)} title="缩放复位">{Math.round(port.scale * 100)}%</button>
        <button className="icon" onClick={() => zoom(port.scale * 1.2)} title="放大" aria-label="放大"><Plus /></button>
      </div>
    </div>}
  </div>
})
