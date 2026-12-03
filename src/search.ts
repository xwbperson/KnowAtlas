import { descendants, type Id, type Index, type Item, type Node, type Parent, type Target } from './model'
import type { Mastery } from './mastery'

export type SearchScope = 'workspace' | 'folder' | 'tree' | 'branch'
export type SearchPreset = { scope: SearchScope; mastery: Mastery }
export type SearchLocation = { folder: Parent; tree: Parent; node?: Id }
type SearchContents = { items: Iterable<Item>; nodes: Iterable<Node> }

export function scopeContents(index: Index, scope: SearchScope, location: SearchLocation): SearchContents {
  if (scope === 'tree') {
    const tree = location.tree && index.items.get(location.tree)
    return tree ? { items: [tree], nodes: index.byTree.get(tree.id) ?? [] } : { items: [], nodes: [] }
  }
  if (scope === 'branch') {
    const node = location.node && index.nodes.get(location.node)
    return { items: [], nodes: node ? [node, ...descendants(index.children, node.id)] : [] }
  }
  if (scope === 'folder' && location.folder) {
    const folder = index.items.get(location.folder)
    const items = folder ? [folder, ...descendants(index.directory, folder.id)] : []
    return { items, nodes: items.flatMap(item => index.byTree.get(item.id) ?? []) }
  }
  return { items: index.items.values(), nodes: index.nodes.values() }
}

export function searchContent(contents: SearchContents, query: string, tag: string, mastery: Mastery | 'all'): Target[] {
  if (!query && !tag && mastery === 'all') return []
  const rankTitle = (name: string) => {
    const title = name.toLocaleLowerCase()
    if (title === query) return 0
    if (title.startsWith(query)) return 1
    return title.includes(query) ? 2 : -1
  }
  const ranked: Target[][] = [[], [], [], []]
  const matchedRoots = new Set<Id>()
  if (!tag && mastery === 'all') {
    for (const item of contents.items) {
      const rank = rankTitle(item.name)
      if (rank < 0) continue
      ranked[rank].push({ type: item.kind, id: item.id })
      if (item.rootId) matchedRoots.add(item.rootId)
    }
  }
  for (const node of contents.nodes) {
    if (matchedRoots.has(node.id) || (tag && !node.tags.includes(tag))) continue
    if (mastery !== 'all' && (node.parentId === null || node.mastery !== mastery)) continue
    const rank = query ? rankTitle(node.name) : -1
    if (rank >= 0) ranked[rank].push({ type: 'node', id: node.id })
    else if (!query || node.description.toLocaleLowerCase().includes(query)
      || node.tags.some(value => value.toLocaleLowerCase().includes(query))) {
      ranked[3].push({ type: 'node', id: node.id })
    }
  }
  return ranked.flat()
}
