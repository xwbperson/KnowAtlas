import { forwardRef, memo, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState,
  type CSSProperties, type DragEvent, type MouseEvent, type PointerEvent } from 'react'
import { LocateFixed, Maximize, Minus, Plus } from 'lucide-react'
import { MathText } from './formula'
import { edgePath, layout, visibleNodes, type Box, type Size } from './layout'
import { descendants, nodePath, type Direction, type Id, type Index, type Node, type Parent } from './model'
import { layoutNames, type TreeView, type Viewport } from './store'
import { fontStack, type Theme } from './theme'

const clamp = (scale: number) => Math.min(4, Math.max(0.1, scale))
export interface CanvasActions {
  center(id: Id): void
  reset(): void
  step(direction: string): Id | undefined
  focus(): void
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
  preview?: boolean
}

const GRAPH_DRAG = 'application/x-knowatlas-node'
const NodeName = memo(function NodeName({ node, styles, theme }: { node: Node; styles: Theme['node']; theme: Theme }) {
  return <span className="map-name" style={{ maxWidth: theme.layout.maxNodeWidth, padding: theme.layout.paddingY + 'px ' + theme.layout.paddingX + 'px',
    background: styles.fill, border: styles.borderWidth + 'px solid ' + styles.borderColor, borderRadius: styles.radius,
    color: styles.textColor, fontFamily: fontStack(theme.fontFamily), fontSize: styles.fontSize, fontWeight: styles.fontWeight }}>
    <MathText text={node.name} maxWidth={theme.layout.maxNodeWidth} />
  </span>
})

export const Canvas = forwardRef<CanvasActions, Props>(function Canvas(props, ref) {
  const { index, root, view, theme } = props
  const region = useRef<HTMLDivElement>(null)
  const sizes = useRef(new Map<Id, Size>())
  const boxes = useRef(new Map<Id, HTMLElement>())
  const [measurement, setMeasurement] = useState(0)
  const [portSize, setPortSize] = useState({ width: 0, height: 0 })
  const [transient, setTransient] = useState<Viewport>()
  const [drag, setDrag] = useState<{ id: Id; zone: 'child' | 'before' | 'invalid' }>()
  const held = useRef<{ x: number; y: number; start: Viewport; id: number; moved: boolean } | undefined>(undefined)
  const nodeDrag = useRef<Id | undefined>(undefined)
  const anchor = useRef<{ id: Id; x: number; y: number } | undefined>(undefined)
  const rendered = useMemo(() => visibleNodes(index, root, view.collapsed), [index, root, view.collapsed])
  const collapsed = useMemo(() => new Set(view.collapsed), [view.collapsed])
  const branchWeights = useMemo(() => view.layout === 'both'
    ? new Map((index.children.get(root) ?? []).map(child => [child.id, 1 + descendants(index.children, child.id).length]))
    : undefined, [index, root, view.layout])
  const graph = useMemo(() => layout(rendered, sizes.current, view.layout, theme.layout.layerGap, theme.layout.siblingGap, branchWeights),
    [rendered, measurement, view.layout, theme, branchWeights])
  const bounds = graph.bounds
  const previewScale = clamp(Math.min(1, (portSize.width - 36) / Math.max(1, bounds.width), (portSize.height - 30) / Math.max(1, bounds.height)))
  const port = props.preview ? { scale: previewScale,
    x: portSize.width / 2 - (bounds.x + bounds.width / 2) * previewScale,
    y: portSize.height / 2 - (bounds.y + bounds.height / 2) * previewScale }
    : transient ?? view.viewport ?? { x: portSize.width / 2, y: portSize.height / 2, scale: 1 }

  useLayoutEffect(() => {
    const element = region.current
    if (!element) return
    const measure = () => setPortSize({ width: element.clientWidth, height: element.clientHeight })
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [])
  useLayoutEffect(() => {
    const element = region.current
    function read() {
      let changed = false
      for (const [id, box] of boxes.current) {
        const { offsetWidth: width, offsetHeight: height } = box
        const old = sizes.current.get(id)
        if (width !== old?.width || height !== old?.height) {
          sizes.current.set(id, { width, height })
          changed = true
        }
      }
      if (changed) setMeasurement(version => version + 1)
    }
    read()
    const observer = new ResizeObserver(read)
    if (element) observer.observe(element)
    for (const box of boxes.current.values()) observer.observe(box)
    return () => observer.disconnect()
  }, [rendered, view.layout, theme])
  useLayoutEffect(() => {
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
    props.update({ viewport: { ...port, x: portSize.width / 2 - (box.x + box.width / 2) * port.scale,
      y: portSize.height / 2 - (box.y + box.height / 2) * port.scale } })
  }
  const fit = () => {
    const b = graph.bounds
    const top = 26
    const usableHeight = Math.max(1, portSize.height - top - 82)
    const wanted = Math.min((portSize.width - 72) / Math.max(1, b.width), usableHeight / Math.max(1, b.height), 1.5)
    const scale = clamp(wanted)
    props.update({ viewport: { scale, x: portSize.width / 2 - (b.x + b.width / 2) * scale,
      y: top + usableHeight / 2 - (b.y + b.height / 2) * scale } })
    if (wanted < 0.1) props.note('可折叠部分分支，让整棵树适应画布')
  }
  useImperativeHandle(ref, () => ({
    center, reset: () => zoom(1), focus: () => region.current?.focus({ preventScroll: true }),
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
    if (props.preview || event.button !== 0 || (event.target as HTMLElement).closest('button, .canvas-tools, .map-node')) return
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
    if (drag.moved) props.update({ viewport: { ...drag.start, x: drag.start.x + event.clientX - drag.x, y: drag.start.y + event.clientY - drag.y } })
    else if (event.type !== 'pointercancel') props.select(null)
    setTransient(undefined)
  }

  function dropZone(event: DragEvent, node: Node) {
    const source = nodeDrag.current
    if (!source || !event.dataTransfer.types.includes(GRAPH_DRAG)) return
    const rect = event.currentTarget.getBoundingClientRect()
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
  const ink = graph.edges.map(edge => <path key={edge.child} d={edgePath(edge.start, edge.end, edge.vertical, theme.edge.type)} />)

  return <div ref={region} data-focus="canvas" tabIndex={props.preview ? -1 : 0} aria-label="知识画布" className={'canvas' + (props.preview ? ' canvas-preview' : '')}
    style={{ backgroundColor: theme.canvas.background, backgroundImage: pattern, backgroundSize: background + ' ' + background,
      backgroundPosition: port.x + 'px ' + port.y + 'px' }}
    onPointerDown={pointerDown} onPointerMove={pointerMove} onPointerUp={pointerUp} onPointerCancel={pointerUp}
    onContextMenu={event => { if (!props.preview) { event.preventDefault(); props.context(event, null) } }}>
    <div className="canvas-world" style={{ transform: 'translate(' + port.x + 'px,' + port.y + 'px) scale(' + port.scale + ')' }}>
      <svg aria-hidden className="connections" style={{ left: svg.x, top: svg.y }} width={svg.width} height={svg.height}
        viewBox={[svg.x, svg.y, svg.width, svg.height].join(' ')} stroke={theme.edge.color} strokeWidth={theme.edge.width}
        strokeLinejoin="round" strokeLinecap="round" fill="none">{ink}</svg>
      {rendered.map(({ node }) => {
        const box = graph.nodes.get(node.id)!
        const isRoot = node.id === root
        const folded = collapsed.has(node.id)
        const canFold = index.children.has(node.id)
        const foldSide = view.layout === 'down' ? 'down' : view.layout === 'left' || (view.layout === 'both' && box.x + box.width / 2 < 0) ? 'left' : 'right'
        const dropTarget = drag?.id === node.id ? drag.zone : undefined
        return <div key={node.id} ref={element => { if (element) boxes.current.set(node.id, element); else boxes.current.delete(node.id) }}
          className={'map-node fold-' + foldSide + (canFold ? ' has-fold' : '')} data-drop={dropTarget}
          style={{ left: box.x, top: box.y, '--node-edge': theme.edge.color } as CSSProperties}
          onDragOver={event => {
            const plan = dropZone(event, node)
            if (!plan) return
            event.preventDefault()
            event.dataTransfer.dropEffect = plan.zone === 'invalid' ? 'none' : 'move'
            if (drag?.id !== node.id || drag.zone !== plan.zone) setDrag({ id: node.id, zone: plan.zone })
          }}
          onDragLeave={event => { if (!event.currentTarget.contains(event.relatedTarget as globalThis.Node | null)) setDrag(undefined) }}
          onDrop={event => {
            event.preventDefault()
            const plan = dropZone(event, node)
            if (plan && plan.zone !== 'invalid') props.drop(plan.source, plan.parent, plan.after)
            nodeDrag.current = undefined
            setDrag(undefined)
          }}>
          <button type="button" className={'node-button' + (view.selected === node.id ? ' selected' : '')}
            title={node.name} aria-pressed={view.selected === node.id} tabIndex={props.preview ? -1 : 0}
            draggable={!isRoot && !props.preview}
            onDragStart={event => {
              if (isRoot) { event.preventDefault(); return }
              nodeDrag.current = node.id
              event.dataTransfer.setData(GRAPH_DRAG, node.id)
              event.dataTransfer.effectAllowed = 'move'
            }} onDragEnd={() => { nodeDrag.current = undefined; setDrag(undefined) }}
            onClick={() => { if (!props.preview) props.select(node.id) }}
            onDoubleClick={() => { if (!props.preview) props.rename(node.id) }}
            onContextMenu={event => { if (!props.preview) { event.preventDefault(); event.stopPropagation(); props.context(event, node.id) } }}>
            <NodeName node={node} styles={isRoot ? theme.rootNode : theme.node} theme={theme} />
          </button>
          {canFold && <button type="button" className="node-fold" tabIndex={props.preview ? -1 : 0} aria-label={(folded ? '展开 ' : '折叠 ') + node.name}
            title={folded ? '展开' : '折叠'} aria-expanded={!folded}
            onClick={() => { if (!props.preview) { remember(node.id); props.toggle(node.id) } }}>{folded ? '+' : '−'}</button>}
        </div>
      })}
    </div>
    {!props.preview && <div className="canvas-tools">
      <select title="布局方向" aria-label="布局方向" value={view.layout}
        onChange={event => { remember(view.selected || root); props.update({ layout: event.target.value as Direction }) }}>
        {Object.entries(layoutNames).map(([direction, label]) => <option key={direction} value={direction}>{label}</option>)}
      </select>
      <i />
      <button className="icon" onClick={() => center(root)} title="定位根节点" aria-label="定位根节点"><LocateFixed /></button>
      <button className="icon" onClick={fit} title="适应画布" aria-label="适应画布"><Maximize /></button>
      <i />
      <button className="icon" onClick={() => zoom(port.scale / 1.2)} title="缩小" aria-label="缩小"><Minus /></button>
      <button className="zoom" onClick={() => zoom(1)} title="缩放复位">{Math.round(port.scale * 100)}%</button>
      <button className="icon" onClick={() => zoom(port.scale * 1.2)} title="放大" aria-label="放大"><Plus /></button>
    </div>}
  </div>
})
