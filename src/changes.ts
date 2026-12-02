import type { Content, Id, Item, Node } from './model'

interface Changed<T> { before: T | null; after: T | null }

export interface ContentChange {
  items: Changed<Item>[]
  nodes: Changed<Node>[]
}

export interface ContentPatch extends Content {
  removeItems: Id[]
  removeNodes: Id[]
}

function sameRecord(a: Item | Node, b: Item | Node) {
  return a.parentId === b.parentId && a.name === b.name && a.order === b.order
    && a.createdAt === b.createdAt && a.updatedAt === b.updatedAt
}

function diffRows<T extends { id: Id }>(before: T[], after: T[], equal: (a: T, b: T) => boolean) {
  const previous = new Map(before.map(row => [row.id, row]))
  const changed: Changed<T>[] = []
  for (const row of after) {
    const prior = previous.get(row.id)
    previous.delete(row.id)
    if (!prior || !equal(prior, row)) changed.push({ before: prior ?? null, after: row })
  }
  for (const row of previous.values()) changed.push({ before: row, after: null })
  return changed
}

export function diffContent(before: Content, after: Content): ContentChange {
  return {
    items: diffRows(before.items, after.items, (a, b) => sameRecord(a, b) && a.kind === b.kind && a.rootId === b.rootId),
    nodes: diffRows(before.nodes, after.nodes, (a, b) => sameRecord(a, b) && a.treeId === b.treeId
      && a.description === b.description && a.mastery === b.mastery
      && a.tags.length === b.tags.length && a.tags.every((tag, i) => tag === b.tags[i])),
  }
}

export function contentPatch(change: ContentChange, side: 'before' | 'after'): ContentPatch {
  const patch: ContentPatch = { items: [], nodes: [], removeItems: [], removeNodes: [] }
  for (const row of change.items) {
    if (row[side]) patch.items.push(row[side])
    else patch.removeItems.push((row.before ?? row.after)!.id)
  }
  for (const row of change.nodes) {
    if (row[side]) patch.nodes.push(row[side])
    else patch.removeNodes.push((row.before ?? row.after)!.id)
  }
  return patch
}

function applyRows<T extends { id: Id }>(current: T[], rows: T[], removed: Id[]) {
  if (!rows.length && !removed.length) return current
  const incoming = new Map(rows.map(row => [row.id, row]))
  const deleted = new Set(removed)
  const result: T[] = []
  for (const row of current) {
    if (deleted.has(row.id)) continue
    result.push(incoming.get(row.id) ?? row)
    incoming.delete(row.id)
  }
  for (const row of incoming.values()) result.push(row)
  return result
}

export function applyContentPatch(current: Content, patch: ContentPatch): Content {
  return {
    items: applyRows(current.items, patch.items, patch.removeItems),
    nodes: applyRows(current.nodes, patch.nodes, patch.removeNodes),
  }
}
