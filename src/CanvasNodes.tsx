import { memo, useCallback, useMemo, type CSSProperties } from 'react'
import { MathText } from './formula'
import type { Graph, Visible } from './layout'
import { masteryLevel, type matchMastery } from './mastery'
import type { Direction, Id, Index, Node } from './model'
import { contrastingText, fontStack, luminance, type Theme } from './theme'

export type DropMark = { id: Id; zone: 'child' | 'before' | 'invalid' }
type Register = (id: Id, element: HTMLDivElement | null) => void

function nodeStyle(styles: Theme['node']) {
  return { '--map-fill': styles.fill, '--map-border-width': styles.borderWidth + 'px', '--map-border-color': styles.borderColor,
    '--map-radius': styles.radius + 'px', '--map-ink': styles.textColor,
    '--map-font-size': styles.fontSize + 'px', '--map-weight': styles.fontWeight } as CSSProperties
}

const NodeName = memo(function NodeName({ name, root, theme, title }: { name: string; root: boolean; theme: Theme; title?: string }) {
  return <span className="map-name" style={root ? nodeStyle(theme.rootNode) : undefined} title={title}>
    {name.includes('$') ? <MathText text={name} maxWidth={theme.layout.maxNodeWidth} /> : name}
  </span>
})

interface NodeProps {
  node: Node; x: number; y: number; side: Direction; root: boolean; foldable: boolean; folded: boolean
  selected: boolean; preview: boolean; mark?: DropMark['zone']; theme: Theme; register: Register
  filter?: 'match' | 'dim' | 'located'; hiddenMatch: boolean
}

const CanvasNode = memo(function CanvasNode({ node, x, y, side, root, foldable, folded, selected, preview, mark, theme, register,
  filter, hiddenMatch }: NodeProps) {
  const attach = useCallback((element: HTMLDivElement | null) => register(node.id, element), [node.id, register])
  const tabIndex = selected && !preview ? 0 : -1
  const display = theme.mastery.display
  const level = masteryLevel(node.mastery)
  const color = theme.mastery.colors[level.key]
  const styles = root ? theme.rootNode : theme.node
  const label = level.mark + ' · ' + level.label
  const borderHalo = display === 'border' && (styles.borderWidth === 0 || Math.abs(luminance(color) - luminance(theme.canvas.background)) < .10)
  const paint = display === 'none' ? undefined : { '--mastery-color': color, '--mastery-ink': display === 'level' ? contrastingText(color) : undefined,
    borderRadius: borderHalo ? styles.radius + 2 : undefined } as CSSProperties
  return <div ref={attach} data-node-id={node.id} data-drop={mark} data-filter={filter} style={{ left: x, top: y }}
    className={'map-node fold-' + side + (foldable ? ' has-fold' : '')}>
    <button type="button" className={'node-button' + (selected ? ' selected' : '') + (borderHalo ? ' mastery-border-halo' : '')}
      title={node.name} aria-description={display === 'none' ? undefined : label}
      data-mastery-display={display} style={paint} aria-pressed={selected} tabIndex={tabIndex} draggable={!root && !preview}>
      <NodeName name={node.name} root={root} theme={theme} title={display === 'border' ? label : undefined} />
      {(display === 'dot' || display === 'level') && <span className="canvas-mastery" title={label} aria-hidden="true">
        {display === 'level' && level.mark}
      </span>}
    </button>
    {foldable && <button type="button" className="node-fold" tabIndex={tabIndex} aria-label={(folded ? '展开 ' : '折叠 ') + node.name}
      data-hidden-match={hiddenMatch || undefined} aria-description={hiddenMatch ? '含匹配的后代' : undefined}
      title={hiddenMatch ? '展开 · 含匹配的后代' : folded ? '展开' : '折叠'} aria-expanded={!folded}>{folded ? '+' : '−'}</button>}
  </div>
})

interface NodesProps {
  rendered: Visible[]; graph: Graph; index: Index; collapsed: Set<Id>; direction: Direction
  root: Id; selected: Id; drag?: DropMark; preview: boolean; theme: Theme; register: Register
  filter?: ReturnType<typeof matchMastery>; located?: Id
}

export const CanvasNodes = memo(function CanvasNodes(props: NodesProps) {
  const { rendered, graph, index, direction, drag, theme, filter } = props
  const style = useMemo(() => ({ ...nodeStyle(theme.node), '--node-edge': theme.edge.color, '--node-line': theme.edge.width + 'px',
    '--map-width': theme.layout.maxNodeWidth + 'px', '--map-padding': theme.layout.paddingY + 'px ' + theme.layout.paddingX + 'px',
    '--map-font': fontStack(theme.fontFamily), '--mastery-outline': contrastingText(theme.canvas.background) } as CSSProperties), [theme])
  return <div style={style}>
    {rendered.map(({ node }) => {
      const box = graph.nodes.get(node.id)!
      const root = node.id === props.root
      const selected = node.id === props.selected
      const folded = props.collapsed.has(node.id)
      const ancestor = filter?.ancestors.has(node.id) ?? false
      let emphasis: NodeProps['filter']
      if (filter) {
        if (node.id === props.located) emphasis = 'located'
        else if (filter.matches.has(node.id)) emphasis = 'match'
        else if (!root && !ancestor && !selected) emphasis = 'dim'
      }
      const left = direction === 'left' || (direction === 'both' && box.x + box.width / 2 < 0)
      return <CanvasNode key={node.id} node={node} x={box.x} y={box.y} side={direction === 'down' ? 'down' : left ? 'left' : 'right'}
        root={root} foldable={index.children.has(node.id)} folded={folded} selected={selected}
        preview={props.preview} theme={theme} register={props.register}
        mark={drag?.id === node.id ? drag.zone : undefined} filter={emphasis} hiddenMatch={folded && ancestor} />
    })}
  </div>
})
