import { useMemo, useRef, type PointerEvent } from 'react'
import type { Box, Graph, Point, Size } from './layout'
import type { Id } from './model'
import type { Viewport } from './store'

const width = 184
const height = 106
const inset = 9
const bound = (value: number, low: number, high: number) => Math.max(low, Math.min(high, value))

function project(graph: Graph) {
  const box = graph.bounds
  // Fit each axis so that even very tall sibling lists retain legible branch columns.
  const sx = Math.min(.26, (width - 2 * inset) / Math.max(1, box.width))
  const sy = Math.min(.26, (height - 2 * inset) / Math.max(1, box.height))
  const tx = width / 2 - (box.x + box.width / 2) * sx
  const ty = height / 2 - (box.y + box.height / 2) * sy
  const point = (x: number, y: number) => ({ x: tx + x * sx, y: ty + y * sy })
  const midpoint = (box: Box) => point(box.x + box.width / 2, box.y + box.height / 2)
  const nodes: string[] = []
  for (const box of graph.nodes.values()) {
    const p = midpoint(box)
    const w = Math.max(1.5, box.width * sx), h = Math.max(1.3, box.height * sy)
    nodes.push(`M${p.x - w / 2},${p.y - h / 2}h${w}v${h}h${-w}Z`)
  }
  return { sx, sy, tx, ty, point, midpoint, nodes: nodes.join('') }
}

interface Props {
  graph: Graph; edges: string; trail: string; root: Id; selected: Id; port: Viewport; size: Size; total: number
  navigate(center: Point, commit: boolean): void; cancel(): void; center(id: Id): void
}

export function Minimap({ graph, edges, trail, root, selected, port, size, total, navigate, cancel, center }: Props) {
  const projection = useMemo(() => project(graph), [graph])
  const { sx, sy, tx, ty } = projection
  const worldCenter = { x: (size.width / 2 - port.x) / port.scale, y: (size.height / 2 - port.y) / port.scale }
  const start = projection.point(-port.x / port.scale, -port.y / port.scale)
  const end = projection.point((size.width - port.x) / port.scale, (size.height - port.y) / port.scale)
  const left = bound(start.x, 1, width - 3), top = bound(start.y, 1, height - 3)
  const right = bound(end.x, left + 2, width - 1), bottom = bound(end.y, top + 2, height - 1)
  const rootPoint = projection.midpoint(graph.nodes.get(root)!)
  const node = graph.nodes.get(selected)
  const selectedPoint = node && projection.midpoint(node)
  const gesture = useRef<{ id: number; down: Point; offset: Point; moved: boolean } | null>(null)
  function at(event: PointerEvent<HTMLButtonElement>) {
    const rect = event.currentTarget.getBoundingClientRect()
    return { x: bound((event.clientX - rect.left) / rect.width * width, 0, width),
      y: bound((event.clientY - rect.top) / rect.height * height, 0, height) }
  }
  const world = ({ x, y }: Point) => ({ x: (x - tx) / sx, y: (y - ty) / sy })
  const stop = (event: PointerEvent<HTMLButtonElement>) => {
    if (gesture.current?.id === event.pointerId) { gesture.current = null; cancel() }
  }
  function move(event: PointerEvent<HTMLButtonElement>, commit: boolean) {
    const drag = gesture.current
    if (!drag || event.pointerId !== drag.id) return
    const point = at(event)
    if (Math.hypot(point.x - drag.down.x, point.y - drag.down.y) > 2) drag.moved = true
    if (!commit && !drag.moved) return
    const next = world(point)
    if (drag.moved) { next.x += drag.offset.x; next.y += drag.offset.y }
    if (commit) gesture.current = null
    navigate(next, commit)
  }

  return <section className="minimap" aria-label="画布小地图">
    <header><strong>小地图</strong><span title="当前展开的节点数 / 全树节点数（含根节点）">{graph.nodes.size} / {total}</span></header>
    <button type="button" className="minimap-surface" aria-label="小地图导航"
      title="单击定位，拖动视口框平移。方向键平移，Home 定位根节点，Enter 定位当前节点。"
      onPointerDown={event => {
        if (event.button !== 0 || gesture.current) return
        event.currentTarget.setPointerCapture(event.pointerId)
        const down = at(event), p = world(down)
        const inside = down.x >= start.x && down.x <= end.x && down.y >= start.y && down.y <= end.y
        gesture.current = { id: event.pointerId, down, moved: false,
          offset: inside ? { x: worldCenter.x - p.x, y: worldCenter.y - p.y } : { x: 0, y: 0 } }
        if (!inside) navigate(p, false)
      }}
      onPointerMove={event => move(event, false)} onPointerUp={event => move(event, true)}
      onPointerCancel={stop} onLostPointerCapture={stop}
      onClick={event => { if (event.detail === 0) center(selected || root) }}
      onKeyDown={event => {
        if (event.ctrlKey || event.altKey || event.metaKey) return
        const shifts: Record<string, Point> = { ArrowUp: { x: 0, y: -1 }, ArrowDown: { x: 0, y: 1 },
          ArrowLeft: { x: -1, y: 0 }, ArrowRight: { x: 1, y: 0 } }
        const delta = shifts[event.key]
        if (event.key === 'Home') center(root)
        else if (delta) navigate({ x: worldCenter.x + delta.x * size.width / (4 * port.scale),
          y: worldCenter.y + delta.y * size.height / (4 * port.scale) }, true)
        else return
        event.preventDefault()
        event.stopPropagation()
      }}>
      <svg viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none" aria-hidden="true">
        <g transform={`translate(${tx} ${ty}) scale(${sx} ${sy})`} fill="none">
          <path className="minimap-edges" d={edges} vectorEffect="non-scaling-stroke" />
          {trail && <path className="minimap-trail" d={trail} vectorEffect="non-scaling-stroke" />}
        </g>
        <path className="minimap-nodes" d={projection.nodes} />
        <rect className="minimap-viewport" x={left} y={top} width={right - left} height={bottom - top} rx="2" />
        <path className="minimap-root" d={`M${rootPoint.x},${rootPoint.y - 3.6}l3.6,3.6 -3.6,3.6 -3.6,-3.6Z`} />
        {selectedPoint && <circle className="minimap-selection" cx={selectedPoint.x} cy={selectedPoint.y} r="3.2" />}
      </svg>
    </button>
  </section>
}
