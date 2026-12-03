import { invoke } from '@tauri-apps/api/core'
import { descendants, directoryPath, indexContent, nodePath, type Content, type Direction, type Id, type Index, type Parent, type Target } from './model'
import { validateTheme } from './exchange'
import { light, type Theme } from './theme'
import type { ContentChange, ContentPatch } from './changes'

export interface Viewport { x: number; y: number; scale: number }
export interface TreeView {
  collapsed: Id[]
  selected: Id
  viewport: Viewport | null
  layout: Direction
  updatedAt?: string
}

export interface View {
  folder: Parent
  tree: Parent
  openFolders: Id[]
  left: number
  right: number
  hideLeft: boolean
  hideRight: boolean
  showMinimap: boolean
  showOutline: boolean
  trees: Record<Id, TreeView>
  window?: { x: number; y: number; width: number; height: number }
}

export interface Settings { layout: Direction; expandDepth: number; appearance: 'light' | 'dark' }
export interface Session {
  identity: { id: string; name: string; dataVersion: number; createdAt: string }
  path: string
  token: string
  content: Content
  revision: string
  settings: Settings
  theme: Theme
  view: View
  warning: string | null
}

export interface Backup {
  path: string
  createdAt?: string
  revision?: string
  kind: 'auto' | 'manual' | 'protected'
  valid: boolean
  dataVersion?: number
  error?: string
}

export interface LatestBackup { createdAt: string; revision: string }

export const defaultView: View = { folder: null, tree: null, openFolders: [], left: 246, right: 316,
  hideLeft: false, hideRight: false, showMinimap: false, showOutline: false, trees: {} }
export const defaultSettings: Settings = { layout: 'right', expandDepth: 2, appearance: 'light' }
export const layoutNames: Record<Direction, string> = { right: '向右', left: '向左', both: '双向', down: '向下' }

const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value)
const direction = (value: unknown): value is Direction => typeof value === 'string' && Object.hasOwn(layoutNames, value)
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
const range = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value))
const ids = (value: unknown): Id[] => Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string') : []

export function cleanView(raw: unknown, index: Index, fallback?: Index): View {
  if (!object(raw)) return structuredClone(defaultView)
  const folders = (id: Id) => index.items.get(id)?.kind === 'folder'
  const trees = (id: Id) => index.items.get(id)?.kind === 'tree'
  const tree = typeof raw.tree === 'string' && trees(raw.tree) ? raw.tree : null
  const previousTree = typeof raw.tree === 'string' ? fallback?.items.get(raw.tree) : undefined
  const requestedFolder = tree ? index.items.get(tree)!.parentId : previousTree?.kind === 'tree' ? previousTree.parentId
    : typeof raw.folder === 'string' ? raw.folder : null
  const folder = requestedFolder && folders(requestedFolder) ? requestedFolder
    : fallback ? directoryPath(fallback, requestedFolder).reverse().find(item => folders(item.id))?.id ?? null : null
  const result: View = {
    folder, tree, openFolders: [...new Set(ids(raw.openFolders).filter(folders))],
    left: finite(raw.left) ? range(raw.left, 176, 420) : defaultView.left,
    right: finite(raw.right) ? range(raw.right, 240, 480) : defaultView.right,
    hideLeft: raw.hideLeft === true, hideRight: raw.hideRight === true, showMinimap: raw.showMinimap === true, showOutline: raw.showOutline === true,
    trees: {},
  }
  if (object(raw.window)) {
    const { x, y, width, height } = raw.window
    if (finite(x) && finite(y) && finite(width) && finite(height) && width >= 760 && height >= 490) result.window = { x, y, width, height }
  }
  if (!object(raw.trees)) return result
  for (const [id, candidate] of Object.entries(raw.trees)) {
    if (!trees(id) || !object(candidate)) continue
    const allowed = (node: Id) => index.nodes.get(node)?.treeId === id
    const collapsed = [...new Set(ids(candidate.collapsed).filter(node => allowed(node) && index.children.has(node)))]
    const blocked = new Set(collapsed)
    const rawSelected = typeof candidate.selected === 'string' ? candidate.selected : null
    const selected = rawSelected && allowed(rawSelected) ? rawSelected : rawSelected && fallback
      ? nodePath(fallback, rawSelected).reverse().find(node => allowed(node.id))?.id ?? index.items.get(id)!.rootId!
      : index.items.get(id)!.rootId!
    const visible = nodePath(index, selected).find(node => blocked.has(node.id))?.id ?? selected
    const port = candidate.viewport
    const viewport = object(port) && finite(port.x) && finite(port.y) && finite(port.scale)
      ? { x: range(port.x, -1e8, 1e8), y: range(port.y, -1e8, 1e8), scale: range(port.scale, 0.1, 4) } : null
    result.trees[id] = { collapsed, selected: visible, viewport, layout: direction(candidate.layout) ? candidate.layout : 'right',
      updatedAt: typeof candidate.updatedAt === 'string' ? candidate.updatedAt : undefined }
  }
  return result
}

export function initialTree(index: Index, tree: Id, settings: Settings): TreeView {
  const root = index.items.get(tree)!.rootId!
  return { collapsed: collapseAt(index, root, settings.expandDepth), selected: root, viewport: null, layout: settings.layout }
}

export function collapseAt(index: Index, root: Id, depth: number): Id[] {
  const pending: [Id, number][] = [[root, 0]]
  const collapsed: Id[] = []
  while (pending.length) {
    const [id, level] = pending.pop()!
    const children = index.children.get(id) ?? []
    if (children.length && level >= depth) collapsed.push(id)
    for (const child of children) pending.push([child.id, level + 1])
  }
  return collapsed
}

export function branchCollapse(index: Index, node: Id, view: TreeView, collapse: boolean) {
  const affected = new Set([node, ...descendants(index.children, node).map(node => node.id)])
  const folded = view.collapsed.filter(id => !affected.has(id))
  if (collapse) folded.push(...[...affected].filter(id => index.children.has(id)))
  return folded
}

export function cleanSession(incoming: Session): Session {
  const index = indexContent(incoming.content)
  const raw: unknown = incoming.settings
  const settings = object(raw) ? {
    layout: direction(raw.layout) ? raw.layout : defaultSettings.layout,
    expandDepth: finite(raw.expandDepth) && Number.isInteger(raw.expandDepth) ? range(raw.expandDepth, 0, 20) : defaultSettings.expandDepth,
    appearance: raw.appearance === 'dark' ? 'dark' as const : 'light' as const,
  } : defaultSettings
  let theme = light
  let warning = incoming.warning
  try {
    if (object(incoming.theme) && Object.keys(incoming.theme).length) theme = validateTheme(incoming.theme)
  } catch (error) { warning = [warning, '主题无效，已使用浅色。' + message(error)].filter(Boolean).join(' ') }
  return { ...incoming, settings, theme, warning, view: cleanView(incoming.view, index) }
}

export interface History { undo: ContentChange[]; redo: ContentChange[] }
export function record(history: History, change: ContentChange): History {
  return { undo: [...history.undo.slice(-14), change], redo: [] }
}
export function nextHistory(history: History, action: 'undo' | 'redo'): History {
  const change = history[action].at(-1)
  if (!change) return history
  return action === 'undo'
    ? { undo: history.undo.slice(0, -1), redo: [...history.redo, change] }
    : { undo: [...history.undo, change], redo: history.redo.slice(0, -1) }
}

export const message = (error: unknown) => error instanceof Error ? error.message : String(error)
export const api = {
  pick: (kind: 'directory' | 'backupDirectory' | 'import' | 'export' | 'markdown', suggested?: string) => invoke<string | null>('pick', { kind, suggested }),
  session: (action: 'open' | 'create' | 'close' | 'standalone', path?: string, name?: string, source?: string, patch?: ContentPatch) =>
    invoke<Session | null>('session', { action, path, name, source, patch }),
  save: (session: Session, patch: ContentPatch) => invoke<string>('save_content', { token: session.token, patch, revision: session.revision }),
  preferences: (session: Session, kind: 'view' | 'configuration' | 'theme', data: unknown) =>
    invoke<void>('save_preferences', { token: session.token, kind, data }),
  backups: <T>(session: Session, kind: 'auto' | 'manual' | 'protected' | 'list' | 'latest' | 'restore', source?: string) =>
    invoke<T>('backups', { token: session.token, kind, source }),
  copyBackup: (session: Session, source: string, directory: string) =>
    invoke<string>('copy_backup', { token: session.token, source, directory }),
  checkBackup: (source: string) => invoke<{ name: string; createdAt: string; dataVersion: number; workspaceId: Id }>('check_backup', { source }),
  read: (path: string) => invoke<string>('read_exchange', { path }),
  write: (session: Session, path: string, data: string, overwrite: boolean, format: 'json' | 'markdown') =>
    invoke<void>('write_exchange', { token: session.token, path, data, overwrite, format }),
}

export type Focus = Target | null
