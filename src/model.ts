import { isMastery, type Mastery } from './mastery'

export type Kind = 'folder' | 'tree'
export type Direction = 'right' | 'left' | 'both' | 'down'
export type Id = string
export type Parent = Id | null

interface RecordBase {
  id: Id
  parentId: Parent
  name: string
  order: number
  createdAt: string
  updatedAt: string
}

export interface Item extends RecordBase {
  kind: Kind
  rootId: Parent
}

export interface Node extends RecordBase {
  treeId: Id
  description: string
  tags: string[]
  mastery: Mastery
}

export interface Content {
  items: Item[]
  nodes: Node[]
}

export type Target = { type: Kind | 'node'; id: Id }
export type Clip = { mode: 'copy' | 'cut'; target: Target; snapshot?: Content }

export function hasNameLineBreak(value: string) {
  return /[\r\n\u0085\u2028\u2029]/u.test(value)
}

export function nameOf(value: string): string {
  if (hasNameLineBreak(value)) throw new Error('名称只能占一行')
  const name = value.replace(/^[\p{White_Space}\uFEFF]+|[\p{White_Space}\uFEFF]+$/gu, '').normalize('NFC')
  if (!name) throw new Error('请输入名称')
  return name
}

export function indexContent(data: Content) {
  const items = new Map<Id, Item>()
  const nodes = new Map<Id, Node>()
  const directory = new Map<Parent, Item[]>()
  const children = new Map<Parent, Node[]>()
  const byTree = new Map<Id, Node[]>()
  const labels = new Map<string, number>()
  const directoryNames = new Map<Parent, Set<string>>()
  const childNames = new Map<Id, Set<string>>()
  for (const item of data.items) {
    items.set(item.id, item)
    push(directory, item.parentId, item)
    addName(directoryNames, item.parentId, item.kind + ':' + item.name)
  }
  for (const node of data.nodes) {
    nodes.set(node.id, node)
    push(children, node.parentId, node)
    push(byTree, node.treeId, node)
    if (node.parentId) addName(childNames, node.parentId, node.name)
    for (const label of node.tags) labels.set(label, (labels.get(label) ?? 0) + 1)
  }
  for (const values of [...directory.values(), ...children.values()]) values.sort((a, b) => a.order - b.order)
  return { items, nodes, directory, children, byTree, labels, directoryNames, childNames }
}

export type Index = ReturnType<typeof indexContent>

function push<K, V>(map: Map<K, V[]>, key: K, value: V) {
  const array = map.get(key)
  if (array) array.push(value)
  else map.set(key, [value])
}

function addName<K>(map: Map<K, Set<string>>, key: K, name: string) {
  const names = map.get(key)
  if (names) names.add(name)
  else map.set(key, new Set([name]))
}

export function directoryPath(index: Index, id: Parent): Item[] {
  const result: Item[] = []
  for (let cursor = id; cursor;) {
    const item = index.items.get(cursor)
    if (!item) break
    result.push(item)
    cursor = item.parentId
  }
  return result.reverse()
}

export function nodePath(index: Index, id: Id): Node[] {
  const result: Node[] = []
  for (let cursor: Parent = id; cursor;) {
    const node = index.nodes.get(cursor)
    if (!node) break
    result.push(node)
    cursor = node.parentId
  }
  return result.reverse()
}

export function descendants<T extends RecordBase>(index: Map<Parent, T[]>, id: Id): T[] {
  const result: T[] = []
  const todo = [...(index.get(id) ?? [])].reverse()
  while (todo.length) {
    const child = todo.pop()!
    result.push(child)
    const children = index.get(child.id) ?? []
    for (let i = children.length - 1; i >= 0; i--) todo.push(children[i])
  }
  return result
}

function touch(object: RecordBase) { object.updatedAt = new Date().toISOString() }

function base(name: string, parentId: Parent, order: number): RecordBase {
  const createdAt = new Date().toISOString()
  return { id: crypto.randomUUID(), name: nameOf(name), parentId, order, createdAt, updatedAt: createdAt }
}

function sequence<T extends RecordBase>(siblings: T[], object: T, after?: Parent) {
  if (after === undefined) {
    object.order = (siblings.at(-1)?.order ?? -1) + 1
    siblings.push(object)
    return
  }
  const at = after === null ? 0 : siblings.findIndex(item => item.id === after) + 1
  if (after && at === 0) throw new Error('插入位置已不存在')
  siblings.splice(at, 0, object)
  reorder(siblings)
}

function reorder(siblings: RecordBase[]) {
  siblings.forEach((sibling, order) => {
    if (sibling.order !== order) {
      sibling.order = order
      touch(sibling)
    }
  })
}

function assertUnique(siblings: RecordBase[], name: string, id?: Id) {
  if (siblings.some(other => other.name === name && other.id !== id)) throw new Error('该位置已有同名对象「' + name + '」')
}

function requireItem(index: Index, id: Id): Item {
  const item = index.items.get(id)
  if (!item) throw new Error('目录对象已不存在')
  return item
}

function requireNode(index: Index, id: Id): Node {
  const node = index.nodes.get(id)
  if (!node) throw new Error('节点已不存在')
  return node
}

export function addItem(data: Content, index: Index, kind: Kind, parentId: Parent, value: string, after?: Parent): Item {
  if (parentId && requireItem(index, parentId).kind !== 'folder') throw new Error('请选择目标文件夹')
  const item: Item = { ...base(value, parentId, 0), kind, rootId: null }
  const siblings = index.directory.get(parentId) ?? []
  const key = kind + ':' + item.name
  if (index.directoryNames.get(parentId)?.has(key)) throw new Error('该位置已有同名对象「' + item.name + '」')
  sequence(siblings, item, after)
  index.directory.set(parentId, siblings)
  index.items.set(item.id, item)
  addName(index.directoryNames, parentId, key)
  data.items.push(item)
  if (kind === 'tree') {
    const root: Node = { ...base(item.name, null, 0), treeId: item.id, description: '', tags: [], mastery: null }
    item.rootId = root.id
    data.nodes.push(root)
    index.nodes.set(root.id, root)
    push(index.byTree, item.id, root)
  }
  return item
}

export function addNode(data: Content, index: Index, parentId: Id, value: string, after?: Parent): Node {
  const parent = requireNode(index, parentId)
  const node: Node = { ...base(value, parentId, 0), treeId: parent.treeId, description: '', tags: [], mastery: null }
  const siblings = index.children.get(parentId) ?? []
  if (index.childNames.get(parentId)?.has(node.name)) throw new Error('该位置已有同名对象「' + node.name + '」')
  sequence(siblings, node, after)
  index.children.set(parentId, siblings)
  index.nodes.set(node.id, node)
  addName(index.childNames, parentId, node.name)
  push(index.byTree, node.treeId, node)
  data.nodes.push(node)
  return node
}

export function rename(index: Index, target: Target, value: string): boolean {
  const newName = nameOf(value)
  const object = target.type === 'node' ? requireNode(index, target.id) : requireItem(index, target.id)
  if (newName === object.name) return false
  const item = 'treeId' in object ? object.parentId === null ? requireItem(index, object.treeId) : null : object
  if (item) {
    assertUnique((index.directory.get(item.parentId) ?? []).filter(sibling => sibling.kind === item.kind), newName, item.id)
    item.name = newName
    touch(item)
    if (item.rootId) {
      const root = requireNode(index, item.rootId)
      root.name = newName
      touch(root)
    }
  } else {
    assertUnique(index.children.get(object.parentId) ?? [], newName, object.id)
    object.name = newName
    touch(object)
  }
  return true
}

export function editDescription(index: Index, id: Id, value: string) {
  const node = requireNode(index, id)
  if (node.description === value) return false
  node.description = value
  touch(node)
  return true
}

export function editTags(index: Index, id: Id, tags: string[]) {
  const node = requireNode(index, id)
  const normalized = tags.map(nameOf)
  if (new Set(normalized).size !== normalized.length) throw new Error('节点中存在同名标签')
  if (node.tags.length === normalized.length && node.tags.every((label, i) => label === normalized[i])) return false
  node.tags = normalized
  touch(node)
  return true
}

export function editMastery(index: Index, id: Id, value: Mastery) {
  const node = requireNode(index, id)
  if (!isMastery(value)) throw new Error('掌握程度须为未评估或 L1–L4')
  if (node.mastery === value) return false
  node.mastery = value
  touch(node)
  return true
}

export function move(index: Index, target: Target, parent: Parent, after?: Parent, proposedName?: string): boolean {
  if (target.type === 'node') {
    const object = requireNode(index, target.id)
    if (!object.parentId || !parent) throw new Error('请选择非根节点和有效的目标父节点')
    const newParent = requireNode(index, parent)
    if (nodePath(index, parent).some(ancestor => ancestor.id === object.id)) throw new Error('不能移动到自身或后代下面')
    const old = index.children.get(object.parentId) ?? []
    const destination = (index.children.get(parent) ?? []).filter(node => node.id !== object.id)
    const name = proposedName === undefined ? object.name : nameOf(proposedName)
    assertUnique(destination, name)
    const previous = old[old.indexOf(object) - 1]?.id ?? null
    if (object.parentId === parent && name === object.name && (after === previous || (after === undefined && old.at(-1) === object))) return false
    reorder(old.filter(candidate => candidate.id !== object.id))
    object.parentId = parent
    object.name = name
    if (object.treeId !== newParent.treeId) {
      for (const node of [object, ...descendants(index.children, object.id)]) {
        node.treeId = newParent.treeId
        touch(node)
      }
    }
    sequence(destination, object, after)
    touch(object)
    return true
  }

  const item = requireItem(index, target.id)
  if (parent && requireItem(index, parent).kind !== 'folder') throw new Error('请选择目标文件夹')
  if (directoryPath(index, parent).some(ancestor => ancestor.id === item.id)) throw new Error('不能移动到自身或后代下面')
  const old = index.directory.get(item.parentId) ?? []
  const destination = (index.directory.get(parent) ?? []).filter(entry => entry.id !== item.id)
  const name = proposedName === undefined ? item.name : nameOf(proposedName)
  assertUnique(destination.filter(entry => entry.kind === item.kind), name)
  const previous = old[old.indexOf(item) - 1]?.id ?? null
  if (item.parentId === parent && name === item.name && (after === previous || (after === undefined && old.at(-1) === item))) return false
  reorder(old.filter(entry => entry.id !== item.id))
  item.parentId = parent
  if (name !== item.name && item.rootId) {
    const root = requireNode(index, item.rootId)
    root.name = name
    touch(root)
  }
  item.name = name
  sequence(destination, item, after)
  touch(item)
  return true
}

export function removal(index: Index, target: Target) {
  if (target.type === 'node') {
    const node = requireNode(index, target.id)
    if (!node.parentId) throw new Error('请从知识目录删除整棵树')
    return { items: [], nodes: [node, ...descendants(index.children, node.id)] }
  }
  const item = requireItem(index, target.id)
  const items = [item, ...(item.kind === 'folder' ? descendants(index.directory, item.id) : [])]
  return { items, nodes: items.flatMap(item => index.byTree.get(item.id) ?? []) }
}

export function remove(data: Content, index: Index, target: Target) {
  const deleted = removal(index, target)
  const items = new Set(deleted.items.map(item => item.id))
  const nodes = new Set(deleted.nodes.map(node => node.id))
  data.items = data.items.filter(item => !items.has(item.id))
  data.nodes = data.nodes.filter(node => !nodes.has(node.id))
}

export function copyInto(data: Content, index: Index, source: Index, target: Target, parent: Parent, name: string): Target {
  if (target.type === 'node') {
    if (!parent) throw new Error('请选择目标父节点')
    const original = requireNode(source, target.id)
    const root = addNode(data, index, parent, name)
    copyBranch(data, index, source, original, root)
    return { type: 'node', id: root.id }
  }
  const original = requireItem(source, target.id)
  const root = addItem(data, index, original.kind, parent, name)
  const pending: [Item, Item][] = [[original, root]]
  while (pending.length) {
    const [from, to] = pending.pop()!
    if (from.rootId && to.rootId) {
      copyBranch(data, index, source, requireNode(source, from.rootId), requireNode(index, to.rootId))
    } else {
      for (const item of source.directory.get(from.id) ?? []) {
        pending.push([item, addItem(data, index, item.kind, to.id, item.name)])
      }
    }
  }
  return { type: root.kind, id: root.id }
}

function copyBranch(data: Content, index: Index, source: Index, root: Node, copy: Node) {
  const pending: [Node, Node][] = [[root, copy]]
  while (pending.length) {
    const [from, to] = pending.pop()!
    to.description = from.description
    to.tags = [...from.tags]
    to.mastery = from.mastery
    for (const child of source.children.get(from.id) ?? []) {
      pending.push([child, addNode(data, index, to.id, child.name)])
    }
  }
}
