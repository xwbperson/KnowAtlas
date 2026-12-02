import { memo, useCallback, useMemo, type CSSProperties } from 'react'
import { MathText } from './formula'
import type { Graph, Visible } from './layout'
import type { Direction, Id, Index, Node } from './model'
import { fontStack, type Theme } from './theme'

export type DropMark = { id: Id; zone: 'child' | 'before' | 'invalid' }
type Register = (id: Id, element: HTMLDivElement | null) => void

function nodeStyle(styles: Theme['node']) {
  return { '--map-fill': styles.fill, '--map-border': styles.borderWidth + 'px solid ' + styles.borderColor,
    '--map-radius': styles.radius + 'px', '--map-ink': styles.textColor,
    '--map-font-size': styles.fontSize + 'px', '--map-weight': styles.fontWeight } as CSSProperties
}

const NodeName = memo(function NodeName({ name, root, theme }: { name: string; root: boolean; theme: Theme }) {
  return <span className="map-name" style={root ? nodeStyle(theme.rootNode) : undefined}>
    {name.includes('$') ? <MathText text={name} maxWidth={theme.layout.maxNodeWidth} /> : name}
  </span>
})

interface NodeProps {
  node: Node; x: number; y: number; side: Direction; root: boolean; foldable: boolean; folded: boolean
  selected: boolean; preview: boolean; mark?: DropMark['zone']; theme: Theme; register: Register
}

const CanvasNode = memo(function CanvasNode({ node, x, y, side, root, foldable, folded, selected, preview, mark, theme, register }: NodeProps) {
  const attach = useCallback((element: HTMLDivElement | null) => register(node.id, element), [node.id, register])
  const tabIndex = selected && !preview ? 0 : -1
  return <div ref={attach} data-node-id={node.id} data-drop={mark} style={{ left: x, top: y }}
    className={'map-node fold-' + side + (foldable ? ' has-fold' : '')}>
    <button type="button" className={'node-button' + (selected ? ' selected' : '')}
      title={node.name} aria-pressed={selected} tabIndex={tabIndex} draggable={!root && !preview}>
      <NodeName name={node.name} root={root} theme={theme} />
    </button>
    {foldable && <button type="button" className="node-fold" tabIndex={tabIndex} aria-label={(folded ? '展开 ' : '折叠 ') + node.name}
      title={folded ? '展开' : '折叠'} aria-expanded={!folded}>{folded ? '+' : '−'}</button>}
  </div>
})

interface NodesProps {
  rendered: Visible[]; graph: Graph; index: Index; collapsed: Set<Id>; direction: Direction
  root: Id; selected: Id; drag?: DropMark; preview: boolean; theme: Theme; register: Register
}

export const CanvasNodes = memo(function CanvasNodes(props: NodesProps) {
  const { rendered, graph, index, direction, drag, theme } = props
  const style = useMemo(() => ({ ...nodeStyle(theme.node), '--node-edge': theme.edge.color, '--node-line': theme.edge.width + 'px',
    '--map-width': theme.layout.maxNodeWidth + 'px', '--map-padding': theme.layout.paddingY + 'px ' + theme.layout.paddingX + 'px',
    '--map-font': fontStack(theme.fontFamily) } as CSSProperties), [theme])
  return <div style={style}>
    {rendered.map(({ node }) => {
      const box = graph.nodes.get(node.id)!
      const left = direction === 'left' || (direction === 'both' && box.x + box.width / 2 < 0)
      return <CanvasNode key={node.id} node={node} x={box.x} y={box.y} side={direction === 'down' ? 'down' : left ? 'left' : 'right'}
        root={node.id === props.root} foldable={index.children.has(node.id)} folded={props.collapsed.has(node.id)}
        selected={node.id === props.selected} preview={props.preview} theme={theme} register={props.register}
        mark={drag?.id === node.id ? drag.zone : undefined} />
    })}
  </div>
})
