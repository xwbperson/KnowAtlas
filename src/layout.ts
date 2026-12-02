import type { Direction, Id, Index, Node } from './model'

export type Size = { width: number; height: number }
export type Point = { x: number; y: number }
export type Box = Size & Point
export type Visible = { node: Node; depth: number; children: Id[] }
export type Graph = { nodes: Map<Id, Box>; edges: { child: Id; start: Point; end: Point; vertical: boolean }[]; bounds: Box }

export function visibleNodes(index: Index, root: Id, collapsed: Id[]): Visible[] {
  const hidden = new Set(collapsed)
  const pending: [Id, number][] = [[root, 0]]
  const result: Visible[] = []
  while (pending.length) {
    const [id, depth] = pending.pop()!
    const node = index.nodes.get(id)
    if (!node) continue
    const children = hidden.has(id) ? [] : (index.children.get(id) ?? []).map(child => child.id)
    result.push({ node, depth, children })
    for (let i = children.length - 1; i >= 0; i--) pending.push([children[i], depth + 1])
  }
  return result
}

export function layout(entries: Visible[], sizes: Map<Id, Size>, direction: Direction, layerGap: number, siblingGap: number,
  branchWeights?: Map<Id, number>): Graph {
  const nodes = new Map<Id, Box>()
  const edges: Graph['edges'] = []
  if (!entries.length) return { nodes, edges, bounds: { x: 0, y: 0, width: 0, height: 0 } }
  const getSize = (id: Id) => sizes.get(id) ?? { width: 108, height: 38 }
  const root = entries[0]
  const rootBox = getSize(root.node.id)
  nodes.set(root.node.id, { ...rootBox, x: -rootBox.width / 2, y: -rootBox.height / 2 })
  const vertical = direction === 'down'
  const primary = (size: Size) => vertical ? size.height : size.width
  const cross = (size: Size) => vertical ? size.width : size.height
  const blocks = new Map<Id, number>()
  const childSpans = new Map<Id, number>()
  const siblingsSpan = (children: Id[]) => children.reduce((total, child) => total + blocks.get(child)!, 0)
    + Math.max(0, children.length - 1) * siblingGap

  for (let i = entries.length - 1; i >= 0; i--) {
    const { node, children } = entries[i]
    const span = siblingsSpan(children)
    childSpans.set(node.id, span)
    blocks.set(node.id, Math.max(span, cross(getSize(node.id))))
  }
  const createSide = (children: Id[], sign: number) => {
    const group = new Set(children)
    const accepted = new Set<Id>()
    const lengths = [primary(rootBox)]
    for (const entry of entries.slice(1)) {
      if (!group.has(entry.node.id) && !accepted.has(entry.node.parentId!)) continue
      accepted.add(entry.node.id)
      const size = primary(getSize(entry.node.id))
      lengths[entry.depth] = Math.max(lengths[entry.depth] ?? 0, size)
    }
    const offsets = [0]
    for (let depth = 1; depth < lengths.length; depth++) {
      offsets.push(offsets[depth - 1] + lengths[depth - 1] / 2 + layerGap + lengths[depth] / 2)
    }
    const centers = new Map<Id, number>()
    const assign = (ids: Id[], center: number, span: number) => {
      let cursor = center - span / 2
      for (const id of ids) {
        const block = blocks.get(id)!
        centers.set(id, cursor + block / 2)
        cursor += block + siblingGap
      }
    }
    assign(children, 0, siblingsSpan(children))
    for (const { depth, node, children } of entries.slice(1)) {
      const center = centers.get(node.id)
      if (center === undefined) continue
      const parent = nodes.get(node.parentId!)!
      const size = getSize(node.id)
      const main = offsets[depth] * sign
      const box = { ...size, x: (vertical ? center : main) - size.width / 2,
        y: (vertical ? main : center) - size.height / 2 }
      nodes.set(node.id, box)
      const mid = (box: Box) => ({ x: box.x + box.width / 2, y: box.y + box.height / 2 })
      const start = mid(parent)
      const end = mid(box)
      if (vertical) { start.y += parent.height / 2; end.y -= box.height / 2 }
      else { start.x += sign * parent.width / 2; end.x -= sign * box.width / 2 }
      edges.push({ child: node.id, start, end, vertical })
      assign(children, center, childSpans.get(node.id)!)
    }
  }

  if (direction === 'both') {
    const left: Id[] = [], right: Id[] = []
    let leftSpan = 0, rightSpan = 0
    for (const child of root.children) {
      const block = branchWeights?.get(child) ?? blocks.get(child)! + siblingGap
      if (rightSpan <= leftSpan) { right.push(child); rightSpan += block }
      else { left.push(child); leftSpan += block }
    }
    createSide(right, 1)
    createSide(left, -1)
  } else createSide(root.children, direction === 'left' ? -1 : 1)
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
  for (const box of nodes.values()) {
    minX = Math.min(minX, box.x); minY = Math.min(minY, box.y)
    maxX = Math.max(maxX, box.x + box.width); maxY = Math.max(maxY, box.y + box.height)
  }
  return { nodes, edges, bounds: { x: minX, y: minY, width: maxX - minX, height: maxY - minY } }
}

export function edgePath(start: Point, end: Point, vertical: boolean, type: string) {
  const { x, y } = start
  const mx = (x + end.x) / 2
  const my = (y + end.y) / 2
  const begin = 'M ' + x + ' ' + y
  const finish = end.x + ' ' + end.y
  if (type === 'straight') return begin + ' L ' + finish
  if (vertical) {
    return type === 'elbow' ? begin + ' V ' + my + ' H ' + end.x + ' V ' + end.y
      : begin + ' C ' + x + ' ' + my + ' ' + end.x + ' ' + my + ' ' + finish
  }
  return type === 'elbow' ? begin + ' H ' + mx + ' V ' + end.y + ' H ' + end.x
    : begin + ' C ' + mx + ' ' + y + ' ' + mx + ' ' + end.y + ' ' + finish
}
