import type { Id, Index, Node } from './model'

export type Mastery = 1 | 2 | 3 | 4 | null

export const masteryLevels = [
  { value: null, key: 'unassessed', mark: '—', label: '未评估', help: '尚未评价，或该节点只用于组织知识。' },
  { value: 1, key: 'l1', mark: 'L1', label: '初步了解', help: '知道概念或用途，能识别术语，尚不能完整解释或独立使用。' },
  { value: 2, key: 'l2', mark: 'L2', label: '基本理解', help: '能解释基本原理，参考资料后可以完成简单推导、应用或操作。' },
  { value: 3, key: 'l3', mark: 'L3', label: '独立运用', help: '通常无需资料，能独立解释、推导、实现或处理典型问题。' },
  { value: 4, key: 'l4', mark: 'L4', label: '熟练掌握', help: '能灵活运用、分析变体、处理复杂问题，并判断适用条件和局限。' },
] as const

export type MasteryKey = (typeof masteryLevels)[number]['key']
export type MasteryCounts = [number, number, number, number, number]
export const masteryLevel = (value: Mastery) => masteryLevels[value ?? 0]
export const isMastery = (value: unknown): value is Mastery =>
  value === null || typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 4

export function countMastery(nodes: Iterable<Node>) {
  const counts: MasteryCounts = [0, 0, 0, 0, 0]
  for (const node of nodes) {
    if (node.parentId !== null) counts[node.mastery ?? 0]++
  }
  return counts
}

export function matchMastery(index: Index, tree: Id, values: readonly Mastery[]) {
  if (!values.length || values.length === masteryLevels.length) return undefined
  const selected = new Set(values)
  const matches = new Set<Id>()
  const ancestors = new Set<Id>()
  for (const node of index.byTree.get(tree) ?? []) {
    if (!node.parentId || !selected.has(node.mastery)) continue
    matches.add(node.id)
    for (let parent: Id | null = node.parentId; parent && !ancestors.has(parent); parent = index.nodes.get(parent)?.parentId ?? null) {
      ancestors.add(parent)
    }
  }
  return { matches, ancestors }
}
