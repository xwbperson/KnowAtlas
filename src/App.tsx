import { useEffect, useMemo, useRef, useState, type MouseEvent, type PointerEvent } from 'react'
import { availableMonitors, getCurrentWindow } from '@tauri-apps/api/window'
import { PhysicalPosition, PhysicalSize } from '@tauri-apps/api/dpi'
import { Archive, ArrowDownToLine, ArrowUpFromLine, BarChart3, Check, ChevronDown, ChevronRight, CircleAlert, Copy, Ellipsis,
  Folder, FolderOpen, GitFork, LocateFixed, PanelLeft, PanelRight, Plus, Redo2, Search, Settings2, Trash2, Undo2, X } from 'lucide-react'
import { Canvas, type CanvasActions } from './Canvas'
import { PasteOutline, TreeOutline } from './Outlines'
import { appendOutline, markdownOutline } from './outline'
import { useController } from './controller'
import { BackupList, ImportPanel, Modal, NameInput, PopupMenu, Startup, ThemePanel, type MenuEntry } from './dialogs'
import { exportExchange, importContent, parseExchange, prepareImport, type Exchange } from './exchange'
import { MathText } from './formula'
import { masteryLevel, masteryLevels, type Mastery } from './mastery'
import { MasterySwatch } from './MasteryControls'
import { addItem, addNode, copyInto, descendants, directoryPath, editMastery, indexContent, move, nameOf, nodePath, removal, remove, rename,
  type Clip, type Id, type Index, type Item, type Kind, type Parent, type Target } from './model'
import { Directory, FolderPage, Inspector, Overview, SearchPanel } from './panels'
import { api, branchCollapse, collapseAt, initialTree, message, record, type Backup, type History, type Session, type TreeView } from './store'
import { contentPatch, diffContent } from './changes'
import type { SearchLocation, SearchPreset } from './search'

const emptyIndex = indexContent({ items: [], nodes: [] })
const unfiltered: readonly Mastery[] = []
const textField = (form: FormData, key = 'name') => String(form.get(key) ?? '')
const nextPaint = () => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
const submitDialog = () => document.querySelector<HTMLFormElement>('dialog[open] form')?.requestSubmit()

export default function App() {
  const ctl = useController()
  const session = ctl.screen.current
  const browser = session?.view
  const index = useMemo(() => session ? indexContent(session.content) : emptyIndex, [session?.content])
  const tree = browser?.tree ? index.items.get(browser.tree) : undefined
  const selectedTree = tree ? browser!.trees[tree.id] ?? initialTree(index, tree.id, session!.settings) : undefined
  const node = selectedTree ? index.nodes.get(selectedTree.selected) : undefined
  const folder = tree ? tree.parentId : browser?.folder ?? null
  const [menu, setMenu] = useState<{ entries: MenuEntry[]; x: number; y: number }>()
  const [clip, setClip] = useState<Clip>()
  const [unselected, setUnselected] = useState(false)
  const [masteryFilters, setMasteryFilters] = useState<Record<Id, Mastery[]>>({})
  const [focus, setFocus] = useState<'canvas' | 'directory'>('canvas')
  const canvas = useRef<CanvasActions>(null)
  const pendingPosition = useRef<{ id: Id; mode: 'center' | 'reveal' } | undefined>(undefined)
  const shortcuts = useRef<(event: KeyboardEvent) => void>(() => {})
  const closeAction = useRef<() => void>(() => {})
  const isDesktop = '__TAURI_INTERNALS__' in window

  function current() {
    const value = ctl.state.current.current
    if (!value) throw new Error('请先打开工作区')
    return value
  }

  function getIndex(value = current()) {
    return value.content === session?.content ? index : indexContent(value.content)
  }

  function install(value: Session | null, history?: History) {
    if (!value || value.token !== ctl.state.current.current?.token) {
      pendingPosition.current = undefined
      ctl.install(value, history)
      setClip(undefined)
      setUnselected(false)
      setMasteryFilters({})
    }
  }

  function updateTree(id: Id, partial: Partial<TreeView>) {
    const active = ctl.state.current.current
    if (!active) return
    ctl.view(view => {
      const viewOfTree = view.trees[id] ?? initialTree(getIndex(active), id, active.settings)
      return { ...view, trees: { ...view.trees, [id]: { ...viewOfTree, ...partial, updatedAt: new Date().toISOString() } } }
    })
  }

  function showDirectory(id: Parent) {
    const value = current()
    const actual = getIndex(value)
    const item = id ? actual.items.get(id) : null
    if (id && !item) return
    const parents = directoryPath(actual, item?.parentId ?? null).map(entry => entry.id)
    if (item?.kind === 'folder') parents.push(item.id)
    setUnselected(false)
    ctl.view(view => ({ ...view,
      tree: item?.kind === 'tree' ? item.id : null, folder: item?.kind === 'folder' ? item.id : item?.parentId ?? null,
      openFolders: [...new Set([...view.openFolders, ...parents])],
      trees: item?.kind === 'tree' && !view.trees[item.id] ? { ...view.trees, [item.id]: initialTree(actual, item.id, value.settings) } : view.trees,
    }))
  }

  function showNode(id: Id, position?: 'center' | 'reveal') {
    const value = current()
    const actual = getIndex(value)
    const item = actual.nodes.get(id)
    if (!item) return
    if (value.view.tree !== item.treeId) showDirectory(item.treeId)
    const previous = current().view.trees[item.treeId] ?? initialTree(actual, item.treeId, value.settings)
    const visibleParents = new Set(nodePath(actual, id).slice(0, -1).map(ancestor => ancestor.id))
    const collapsed = previous.collapsed.some(folded => visibleParents.has(folded))
      ? previous.collapsed.filter(folded => !visibleParents.has(folded)) : previous.collapsed
    pendingPosition.current = position ? { id, mode: position } : undefined
    setUnselected(false)
    setFocus('canvas')
    updateTree(item.treeId, { selected: id, collapsed })
  }

  useEffect(() => {
    const request = pendingPosition.current
    if (!request || request.id !== selectedTree?.selected) return
    // A newly mounted canvas measures its nodes and viewport before the next frame.
    const frame = requestAnimationFrame(() => {
      const surface = canvas.current
      if (!surface || pendingPosition.current !== request) return
      pendingPosition.current = undefined
      surface[request.mode](request.id)
      surface.focus(request.id)
    })
    return () => cancelAnimationFrame(frame)
  }, [selectedTree])

  function pickDirectory(id: Parent) {
    setFocus('directory')
    void ctl.run(async () => { await ctl.flushView(); showDirectory(id) }, { whenBusy: 'navigate' })
  }
  function pickNode(id: Parent, follow = false) {
    void ctl.run(() => {
      if (id) showNode(id, follow ? 'reveal' : undefined)
      else setUnselected(true)
    }, { whenBusy: 'navigate' })
  }
  function toggleFolder(id: Id) {
    ctl.view(view => ({ ...view, openFolders: view.openFolders.includes(id)
      ? view.openFolders.filter(open => open !== id) : [...view.openFolders, id] }))
  }
  function toggleBranch(id: Id, all?: boolean) {
    if (!tree || !selectedTree) return
    const expanding = all === false || (all === undefined && selectedTree.collapsed.includes(id))
    const large = expanding && descendants(index.children, id).length >= 250
    void ctl.run(async () => {
      if (large) await nextPaint()
      const view = current().view.trees[tree.id] ?? selectedTree
      const folded = view.collapsed.includes(id)
      const collapsed = all === undefined ? folded ? view.collapsed.filter(item => item !== id) : [...view.collapsed, id]
        : branchCollapse(index, id, view, all)
      const hidden = new Set(collapsed)
      const selected = nodePath(index, view.selected).find(ancestor => hidden.has(ancestor.id))?.id ?? view.selected
      updateTree(tree.id, { selected, collapsed })
    }, { indicator: large })
  }

  function nameDialog(title: string, initial: string, submit: (value: string) => Promise<void>, confirm = '保存') {
    return ctl.ask({ title, body: <NameInput value={initial} />, confirm, apply: form => submit(nameOf(textField(form))) })
  }

  function createItem(kind: Kind, parent: Parent = folder) {
    void ctl.run(async () => {
      await nameDialog(kind === 'tree' ? '新建知识树' : '新建文件夹', '', async value => {
        let created: Item | undefined
        await ctl.command((data, fresh) => { created = addItem(data, fresh, kind, parent, value); return true })
        if (created) showDirectory(created.id)
        if (kind === 'tree') { setFocus('canvas'); requestAnimationFrame(() => canvas.current?.focus()) }
      }, '创建')
    })
  }
  function createNode(id: Id, sibling = false) {
    void ctl.run(async () => {
      const selected = getIndex().nodes.get(id)
      if (!selected || (sibling && !selected.parentId)) return
      const parent = sibling ? selected.parentId! : id
      const result = await nameDialog(sibling ? '添加同级节点' : '添加子节点', '', async value => {
        let created: Id | undefined
        await ctl.command((data, fresh) => { created = addNode(data, fresh, parent, value, sibling ? id : undefined).id; return true })
        if (created) showNode(created, 'center')
      }, '添加')
      if (result !== 'third') requestAnimationFrame(() => canvas.current?.focus())
    })
  }

  function renameTarget(target: Target) {
    void ctl.run(async () => {
      const fresh = getIndex()
      const object = target.type === 'node' ? fresh.nodes.get(target.id) : fresh.items.get(target.id)
      if (!object) return
      if (target.type === 'node') showNode(target.id)
      await nameDialog('重命名', object.name, async value => { await ctl.command((_data, fresh) => rename(fresh, target, value)) })
      if (target.type === 'node') requestAnimationFrame(() => canvas.current?.focus())
    }, { whenBusy: 'edit' })
  }

  function pasteOutline(parent: Id) {
    void ctl.run(async () => {
      const index = getIndex()
      const node = index.nodes.get(parent)
      if (!node) throw new Error('目标节点已不存在')
      await ctl.ask({ title: '粘贴缩进大纲', confirm: '添加节点',
        body: <PasteOutline parent={node.name} names={index.childNames.get(parent)} />,
        apply: async form => {
          const text = textField(form, 'outline')
          let added: ReturnType<typeof appendOutline> | undefined
          await ctl.command((data, fresh) => {
            added = appendOutline(data, fresh, parent, text)
            return true
          }, async patch => {
            if (patch.nodes.length >= 1000) await ctl.createBackup(current(), 'protected')
          })
          if (added) {
            showNode(added.first, 'center')
            ctl.notify('已添加 ' + added.count + ' 个节点，可一次撤销')
          }
        } })
    })
  }

  function changeMastery(id: Id, value: Mastery) {
    void ctl.run(async () => {
      const save = async () => { await ctl.command((_data, fresh) => editMastery(fresh, id, value)) }
      try {
        await save()
      } catch (error) {
        const level = masteryLevel(value)
        return (await ctl.ask({ title: '无法保存掌握程度', body: <p>将节点设为「{level.label}」失败。{message(error)}</p>,
          confirm: '重试保存', apply: save })) === 'confirm'
      }
    }, { whenBusy: 'edit' })
  }

  function changeHistory(action: 'undo' | 'redo') {
    void ctl.run(() => ctl.undo(action), { whenBusy: 'edit' })
  }

  function saveNow() {
    void ctl.run(async () => { await ctl.flushView() })
  }

  function deleteTarget(target: Target) {
    void ctl.run(async () => {
      const fresh = getIndex()
      const deleted = removal(fresh, target)
      const label = (deleted.items[0] ?? deleted.nodes[0])!.name
      const wholeTrees = deleted.items.filter(item => item.kind === 'tree').length
      const folders = deleted.items.length - wholeTrees
      await ctl.ask({ title: '删除「' + label + '」？', confirm: '删除', danger: true,
        body: <p>将删除 {deleted.nodes.length - wholeTrees} 个知识节点、{wholeTrees} 棵知识树和 {folders} 个文件夹。可在当前会话中撤销。</p>,
        apply: async () => { await ctl.command((data, fresh) => { remove(data, fresh, target); return true }) } })
    })
  }

  function moveDirect(target: Target, parent: Parent, after?: Parent) {
    void ctl.run(async () => {
      await ctl.command((_data, fresh) => move(fresh, target, parent, after))
      if (target.type === 'node') showNode(target.id)
      else if (parent) ctl.view(view => ({ ...view, openFolders: [...new Set([...view.openFolders, parent])] }))
    })
  }

  function movePicker(target: Target, mode: 'move' | 'copy' = 'move') {
    void ctl.run(async () => {
      const source = current()
      const fresh = getIndex(source)
      const original = target.type === 'node' ? fresh.nodes.get(target.id) : fresh.items.get(target.id)
      if (!original) return
      const candidates = target.type === 'node'
        ? [...fresh.nodes.values()].filter(item => mode === 'copy' || !nodePath(fresh, item.id).some(parent => parent.id === target.id))
          .map(node => ({ id: node.id, name: [
            ...directoryPath(fresh, fresh.items.get(node.treeId)?.parentId ?? null).map(item => item.name),
            ...nodePath(fresh, node.id).map(item => item.name),
          ].join(' / ') }))
        : [{ id: '', name: '工作区根目录' }, ...[...fresh.items.values()]
          .filter(item => item.kind === 'folder' && (mode === 'copy' || !directoryPath(fresh, item.id).some(parent => parent.id === target.id)))
          .map(item => ({ id: item.id, name: directoryPath(fresh, item.id).map(parent => parent.name).join(' / ') }))]
      await ctl.ask({ title: mode === 'move' ? '移动至' : '复制至', confirm: mode === 'move' ? '移动' : '复制',
        body: <>
          <label className="field"><span>目标{target.type === 'node' ? '父节点' : '文件夹'}</span>
            <select name="destination" className="input" defaultValue={original.parentId ?? ''}>
              {candidates.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>
          <NameInput value={mode === 'copy' ? original.name + ' 副本' : original.name} label="目标名称" />
        </>,
        apply: async form => {
          const name = nameOf(textField(form))
          const parent = textField(form, 'destination') || null
          let destination = target
          await ctl.command((data, active) => {
            if (mode === 'move') return move(active, target, parent, undefined, name)
            destination = copyInto(data, active, fresh, target, parent, name)
            return true
          })
          if (destination.type === 'node') showNode(destination.id, 'center')
          else showDirectory(destination.id)
        },
      })
    })
  }

  function copy(target: Target, mode: 'copy' | 'cut') {
    void ctl.run(() => {
      const data = current().content
      const item = target.type === 'node' ? indexContent(data).nodes.get(target.id) : indexContent(data).items.get(target.id)
      if (!item || (mode === 'cut' && target.type === 'node' && !item.parentId)) return
      setClip({ mode, target, snapshot: mode === 'copy' ? data : undefined })
      ctl.notify(mode === 'copy' ? '已复制「' + item.name + '」' : '「' + item.name + '」将在粘贴时移动')
    })
  }

  function paste(parent: Parent, type: 'node' | 'directory') {
    if (!clip || (type === 'node') !== (clip.target.type === 'node')) return
    void ctl.run(async () => {
      const snapshot = indexContent(clip.snapshot ?? current().content)
      const object = clip.target.type === 'node' ? snapshot.nodes.get(clip.target.id) : snapshot.items.get(clip.target.id)
      if (!object) throw new Error('剪贴板中的对象已不存在')
      const fresh = getIndex()
      const siblings = type === 'node' ? (fresh.children.get(parent) ?? [])
        : (fresh.directory.get(parent) ?? []).filter(item => item.kind === clip.target.type)
      const collision = siblings.some(item => item.name === object.name && (clip.mode === 'copy' || item.id !== object.id))
      const commit = async (name: string) => {
        let result = clip.target
        const changed = await ctl.command((data, fresh) => {
          if (clip.mode === 'cut') return move(fresh, clip.target, parent, undefined, name)
          result = copyInto(data, fresh, snapshot, clip.target, parent, name)
          return true
        })
        if (clip.mode === 'cut' && changed) setClip(undefined)
        if (result.type === 'node') showNode(result.id, 'center')
        else showDirectory(result.id)
      }
      if (collision) await nameDialog('粘贴时重命名', object.name + ' 副本', commit, '粘贴')
      else await commit(object.name)
    })
  }

  function exportFile(kind: Exchange['kind'] | 'markdown', id: Parent = null) {
    void ctl.run(async () => {
      await ctl.flushView()
      const value = current()
      const actual = getIndex(value)
      const label = id ? actual.items.get(id)?.name ?? actual.nodes.get(id)?.name ?? value.identity.name
        : kind === 'theme' ? value.theme.name : value.identity.name
      const suggested = [...label.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')].slice(0, 96).join('').replace(/[. ]+$/u, '')
      const reserved = /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(suggested)
      const markdown = kind === 'markdown'
      const format = markdown ? 'markdown' : 'json'
      const labelFormat = markdown ? 'Markdown' : 'JSON'
      const data = kind === 'markdown' ? markdownOutline(actual, id!) : exportExchange(kind, actual, value.identity.name, id, value.theme)
      const path = await api.pick(markdown ? 'markdown' : 'export', (reserved ? 'KnowAtlas-' + suggested : suggested || 'KnowAtlas') + (markdown ? '.md' : '.json'))
      if (!path) return
      try {
        await api.write(value, path, data, false, format)
      } catch (error) {
        // The host's no-clobber write is authoritative even after the native picker returns.
        const exists = /already exists|file exists|os error (80|183)|文件已存在|无法创建已存在/i.test(String(error))
        if (!exists) throw error
        const result = await ctl.ask({ title: '覆盖现有 ' + labelFormat + ' 文件？', confirm: '覆盖', body: <p className="break-path">{path}</p> })
        if (result !== 'confirm') return
        await api.write(value, path, data, true, format)
      }
      ctl.notify(labelFormat + ' 已导出')
    }, { indicator: true })
  }

  function importJson(destination: Parent = folder, parent: Parent = node?.id ?? null, create = false) {
    void ctl.run(async () => {
      const path = await api.pick('import')
      if (!path) return
      const exchange = parseExchange(await api.read(path))
      if (create && exchange.kind !== 'workspace') throw new Error('创建工作区需要 workspace 类型的 JSON')
      if (exchange.kind === 'theme') {
        const value = current()
        await ctl.ask({ title: '预览导入的主题', confirm: '应用主题',
          body: <ThemePanel theme={exchange.payload} settings={value.settings} previewOnly unknown={exchange.unknown} onChange={() => {}} />,
          apply: async () => { await ctl.settings({ theme: exchange.payload }); ctl.notify('主题已应用') } })
        return
      }
      const existing = create ? emptyIndex : getIndex()
      const plan = prepareImport(exchange, existing, destination, parent)
      const label = exchange.kind === 'subtree' ? nodePath(existing, plan.target!).map(node => node.name).join(' / ')
        : directoryPath(existing, plan.target).map(item => item.name).join(' / ') || '工作区根目录'
      await ctl.ask({ title: create ? '从 JSON 创建工作区' : '确认导入 JSON', confirm: create ? '选择目录并导入' : '导入',
        body: <ImportPanel exchange={exchange} roots={plan.roots} target={label} existingTags={new Set(existing.labels.keys())} />,
        apply: async form => {
          const choices = plan.roots.map((root, offset) => ({ name: root.conflict ? textField(form, 'rename-' + offset) : root.name,
            skip: form.has('skip-' + offset) }))
          let first: Target | undefined
          let changed: boolean
          if (create) {
            if (exchange.kind !== 'workspace') throw new Error('创建工作区需要 workspace 类型的 JSON')
            const folder = await api.pick('directory')
            if (!folder) return
            const before = { items: [], nodes: [] }
            const data = { items: [], nodes: [] }
            const added = importContent(data, indexContent(data), plan.target, plan.roots, choices)
            const change = diffContent(before, data)
            changed = added.length > 0
            first = added[0]
            const opened = await api.session('create', folder, exchange.payload.name, undefined, contentPatch(change, 'after'))
            install(opened, changed ? record({ undo: [], redo: [] }, change) : undefined)
          } else {
            await ctl.flushView()
            const value = current()
            changed = await ctl.command((data, fresh) => {
              const added = importContent(data, fresh, plan.target, plan.roots, choices)
              first = added[0]
              return added.length > 0
            }, async patch => {
              if ((exchange.kind === 'workspace' && value.content.items.length) || patch.items.length + patch.nodes.length >= 1000) {
                await ctl.createBackup(value, 'protected')
              }
            })
          }
          if (first?.type === 'node') showNode(first.id, 'center')
          else if (first) showDirectory(first.id)
          ctl.notify(changed ? '导入完成' : '导入完成，内容无变更')
        },
      })
    }, { indicator: true })
  }

  function openWorkspace(create = false) {
    void ctl.run(async () => {
      await ctl.flushView()
      const path = await api.pick('directory')
      if (!path) return
      if (!create) { install(await api.session('open', path)); return }
      await nameDialog('创建工作区', '', async value => { install(await api.session('create', path, value)) }, '创建')
    }, { indicator: true })
  }

  function standalone() {
    void ctl.run(async () => {
      const source = await api.pick('directory')
      if (!source) return
      const backup = await api.checkBackup(source)
      const path = await api.pick('directory')
      if (!path) return
      await ctl.ask({ title: '从备份恢复到新目录', confirm: '恢复并打开',
        body: <><p>将「{backup.name}」截至 {new Date(backup.createdAt).toLocaleString('zh-CN')} 的完整工作区恢复到所选空目录。</p>
          <p className="break-path">{path}</p></>,
        apply: async () => { install(await api.session('standalone', path, undefined, source)) } })
    }, { indicator: true })
  }

  function manualBackup() {
    void ctl.run(async () => {
      let error = await ctl.flushView()
      while (error) {
        const choice = await ctl.ask({ title: '无法保存浏览状态',
          body: <><p>{error}</p><p>可以重试保存最新浏览状态，也可以用磁盘上已保存的状态备份。</p></>,
          confirm: '重试保存', third: '使用已保存的状态', cancel: '取消备份' })
        if (choice === 'cancel') return
        if (choice === 'third') break
        error = await ctl.flushView()
      }
      await ctl.createBackup(current(), 'manual')
      ctl.notify(error ? '手动备份已完成，使用了此前保存的浏览状态' : '手动备份已完成')
    }, { indicator: true })
  }

  function restore(external = false) {
    void ctl.run(async () => {
      await ctl.flushView()
      const value = current()
      let source: string | null = null
      if (external) source = await api.pick('directory')
      else {
        const entries = await api.backups<Backup[]>(value, 'list')
        const hasBackup = entries.some(entry => entry.valid)
        const selected = await ctl.ask({ title: '查看工作区备份', body: <BackupList backups={entries} revision={value.revision} />,
          confirm: hasBackup ? '使用所选备份' : undefined, cancel: '关闭',
          secondary: hasBackup ? { label: '另存所选备份', apply: async form => {
            const directory = await api.pick('backupDirectory')
            if (!directory) return
            const path = await api.copyBackup(value, textField(form, 'backup'), directory)
            return '副本已校验，保存位置为 ' + path
          } } : undefined,
          apply: form => { source = textField(form, 'backup') } })
        if (selected !== 'confirm') return
      }
      if (!source) return
      const chosen = source
      const backup = await api.checkBackup(chosen)
      if (backup.workspaceId !== value.identity.id) throw new Error('此备份属于其他工作区。可从启动页恢复到新目录。')
      await ctl.ask({ title: '恢复所选备份？', danger: true, confirm: '恢复工作区',
        body: <><p>将恢复「{backup.name}」截至 {new Date(backup.createdAt).toLocaleString('zh-CN')} 的内容、主题和浏览状态。</p>
          <p>应用会先为当前工作区建立保护备份。</p></>,
        apply: async () => {
          const previous = current()
          try {
            install(await api.backups<Session>(previous, 'restore', chosen))
            ctl.notify('工作区已恢复')
          } catch (error) {
            try { await api.session('open', previous.path) }
            catch {
              await api.session('close')
              install(null)
            }
            throw error
          }
        } })
    }, { indicator: true })
  }

  function settings() {
    void ctl.run(async () => {
      const value = current()
      let chosen = { theme: value.theme, settings: value.settings }
      let invalid = ''
      await ctl.ask({ title: '外观与布局', confirm: '应用设置',
        body: <ThemePanel theme={chosen.theme} settings={chosen.settings} onChange={(theme, settings) => { chosen = { theme, settings } }}
          onError={error => { invalid = error }} />,
        apply: async () => {
          if (invalid) throw new Error(invalid)
          if (JSON.stringify(value.theme) !== JSON.stringify(chosen.theme) || JSON.stringify(value.settings) !== JSON.stringify(chosen.settings)) {
            await ctl.settings(chosen)
          }
        },
      })
    })
  }

  function searchLocation(value: Session, index: Index): SearchLocation {
    const { folder, tree, trees } = value.view
    const node = tree && !unselected ? trees[tree]?.selected ?? index.items.get(tree)?.rootId : undefined
    return { folder, tree, node: node ?? undefined }
  }

  async function searchDialog(preset?: SearchPreset) {
    let target: Target | undefined
    const value = current()
    const index = getIndex(value)
    await ctl.ask({ title: '搜索知识', cancel: '关闭',
      body: <SearchPanel index={index} location={searchLocation(value, index)} preset={preset}
        go={hit => { target = hit; submitDialog() }} /> })
    if (target?.type === 'node') showNode(target.id, 'center')
    else if (target) showDirectory(target.id)
  }

  function search(preset?: SearchPreset) { void ctl.run(() => searchDialog(preset)) }

  function overview() {
    void ctl.run(async () => {
      let selected: Parent | undefined
      let filter: SearchPreset | undefined
      const value = current()
      const latest = getIndex(value)
      await ctl.ask({ title: '知识概览', cancel: '关闭', body: <Overview index={latest} colors={value.theme.mastery.colors}
        location={searchLocation(value, latest)} find={preset => { filter = preset; submitDialog() }}
        go={id => { selected = id; submitDialog() }} /> })
      if (filter) await searchDialog(filter)
      else if (selected !== undefined) showDirectory(selected)
    })
  }

  function leave() {
    void ctl.run(async () => { await ctl.flushView(); install(await api.session('close')) })
  }

  function present(event: MouseEvent, entries: MenuEntry[], below = false) {
    event.preventDefault()
    const bounds = event.currentTarget.getBoundingClientRect()
    setMenu({ entries, x: below || !event.clientX ? bounds.left : event.clientX, y: below || !event.clientY ? bounds.bottom + 4 : event.clientY })
  }

  function workspaceMenu(event: MouseEvent) {
    present(event, [
      { text: '创建工作区', run: () => openWorkspace(true), icon: <Plus /> },
      { text: '打开或切换工作区', run: () => openWorkspace(), icon: <FolderOpen /> },
      { text: '当前工作区位置', run: () => void ctl.run(async () => { await ctl.ask({ title: '工作区位置', body: <p className="break-path">{current().path}</p>, cancel: '关闭' }) }), icon: <Folder /> },
      { text: '关闭工作区', run: leave, icon: <X /> },
      null,
      { text: '导入 JSON', run: () => importJson(), icon: <ArrowDownToLine /> },
      { text: '导出整个知识库', run: () => exportFile('workspace'), icon: <ArrowUpFromLine /> },
      { text: '导出主题', run: () => exportFile('theme') },
      null,
      { text: '立即备份', run: manualBackup, icon: <Archive /> },
      { text: '查看和恢复备份', run: () => restore() },
      { text: '从外部备份还原…', run: () => restore(true) },
    ], true)
  }

  function directoryMenu(event: MouseEvent, item?: Item, below = false) {
    const target = item && { type: item.kind, id: item.id }
    const destination = item?.kind === 'folder' ? item.id : item?.parentId ?? null
    present(event, [
      ...(!item || item.kind === 'folder' ? [
        { text: '新建文件夹', run: () => createItem('folder', destination), icon: <Folder /> },
        { text: '新建知识树', run: () => createItem('tree', destination), icon: <GitFork /> },
      ] : [{ text: '打开知识树', run: () => pickDirectory(item.id), icon: <GitFork /> }]),
      ...(target ? [
        { text: '重命名', run: () => renameTarget(target), shortcut: 'F2' },
        { text: '移动至…', run: () => movePicker(target) },
        { text: '复制至…', run: () => movePicker(target, 'copy') },
        { text: '复制', run: () => copy(target, 'copy'), shortcut: 'Ctrl+C' },
        { text: '剪切', run: () => copy(target, 'cut'), shortcut: 'Ctrl+X' },
      ] : []),
      { text: '粘贴到此目录', run: () => paste(destination, 'directory'), shortcut: 'Ctrl+V', disabled: !clip || clip.target.type === 'node' },
      null,
      { text: '导入 JSON', run: () => importJson(destination, null), icon: <ArrowDownToLine /> },
      ...(target ? [
        { text: '导出 JSON', run: () => exportFile(item!.kind, target.id), icon: <ArrowUpFromLine /> },
        ...(item?.rootId ? [{ text: '导出 Markdown 大纲', run: () => exportFile('markdown', item.rootId) }] : []),
        { text: '删除', run: () => deleteTarget(target), shortcut: 'Delete', icon: <Trash2 />, danger: true },
      ] : []),
    ], below)
  }

  function canvasMenu(event: MouseEvent, id: Parent) {
    const hit = id ? index.nodes.get(id) : undefined
    const target = hit ? { type: 'node' as const, id: hit.id } : null
    const root = tree?.rootId
    const clipboardTree = tree && { type: 'tree' as const, id: tree.id }
    const settings = selectedTree
    const entries: MenuEntry[] = hit && target ? [
      { text: '添加子节点', run: () => createNode(hit.id), shortcut: 'Tab', icon: <Plus /> },
      { text: '粘贴缩进大纲', run: () => pasteOutline(hit.id) },
      ...(hit.parentId ? [{ text: '添加同级节点', run: () => createNode(hit.id, true), shortcut: 'Enter' }] : []),
      { text: '重命名', run: () => renameTarget(target), shortcut: 'F2' },
      { text: '掌握程度', children: masteryLevels.map(level => ({
        text: level.mark + ' · ' + level.label, title: level.help, checked: hit.mastery === level.value,
        icon: <MasterySwatch color={session!.theme.mastery.colors[level.key]} />, shortcut: 'Alt+' + (level.value ?? 0),
        run: () => changeMastery(hit.id, level.value),
      })) },
      { text: settings?.collapsed.includes(hit.id) ? '展开' : '折叠', run: () => toggleBranch(hit.id), disabled: !index.children.has(hit.id) },
      { text: '展开整个分支', run: () => toggleBranch(hit.id, false), disabled: !index.children.has(hit.id) },
      { text: '折叠整个分支', run: () => toggleBranch(hit.id, true), disabled: !index.children.has(hit.id) },
      { text: '展开到指定层级…', run: expandDepth },
      null,
      { text: hit.parentId ? '复制子树' : '复制树内容', run: () => copy(target, 'copy'), shortcut: 'Ctrl+C', icon: <Copy /> },
      ...(hit.parentId ? [
        { text: '剪切子树', run: () => copy(target, 'cut'), shortcut: 'Ctrl+X' },
        { text: '移动至…', run: () => movePicker(target) },
      ] : []),
      { text: '粘贴为子树', run: () => paste(hit.id, 'node'), shortcut: 'Ctrl+V', disabled: clip?.target.type !== 'node' },
      { text: '定位节点', run: () => void ctl.run(() => showNode(hit.id, 'center')), icon: <LocateFixed /> },
      { text: hit.parentId ? '导出子树' : '导出知识树',
        run: () => exportFile(hit.parentId ? 'subtree' : 'tree', hit.parentId ? hit.id : clipboardTree!.id), icon: <ArrowUpFromLine /> },
      { text: '导出 Markdown 大纲', run: () => exportFile('markdown', hit.id) },
      ...(hit.parentId ? [{ text: '删除子树', run: () => deleteTarget(target), shortcut: 'Delete', danger: true, icon: <Trash2 /> }] : []),
    ] : [
      { text: '定位根节点', run: () => { if (root) canvas.current?.center(root) }, icon: <LocateFixed /> },
      { text: '适应画布', run: () => document.querySelector<HTMLButtonElement>('[aria-label="适应画布"]')?.click() },
      { text: '缩放复位', run: () => canvas.current?.reset(), shortcut: 'Ctrl+0' },
      { text: '展开到指定层级…', run: expandDepth },
      { text: browser?.showOutline && !browser.hideLeft ? '收起当前树大纲' : '打开当前树大纲',
        run: () => ctl.view(view => ({ ...view, hideLeft: false, showOutline: view.hideLeft || !view.showOutline })) },
      { text: '粘贴为根节点的子树', run: () => paste(root ?? null, 'node'), disabled: clip?.target.type !== 'node' },
    ]
    if (hit) {
      const pos = { x: event.clientX, y: event.clientY }
      event.preventDefault()
      void ctl.run(() => { showNode(hit.id); setMenu({ ...pos, entries }) })
    } else present(event, entries, event.currentTarget instanceof HTMLButtonElement)
  }

  function expandDepth() {
    if (!tree?.rootId || !selectedTree) return
    const id = tree.id
    const root = tree.rootId
    void ctl.run(async () => {
      await ctl.ask({ title: '展开到指定层级', confirm: '展开',
        body: <label className="field">层级（根节点为 0）<input className="input" name="depth" type="number" min={0}
          step={1} required defaultValue={2} autoFocus /></label>,
        apply: form => {
          const collapsed = collapseAt(index, root, Number(textField(form, 'depth')))
          const blocked = new Set(collapsed)
          const selected = nodePath(index, selectedTree.selected).find(node => blocked.has(node.id))?.id ?? selectedTree.selected
          updateTree(id, { collapsed, selected })
        },
      })
    })
  }

  function sidebarResize(event: PointerEvent<HTMLDivElement>, side: 'left' | 'right') {
    const start = event.clientX
    const initial = session!.view[side]
    const target = event.currentTarget
    target.setPointerCapture(event.pointerId)
    const drag = (move: globalThis.PointerEvent) => ctl.view(view => ({ ...view, [side]: Math.min(side === 'left' ? 420 : 480,
      Math.max(side === 'left' ? 176 : 240, initial + (move.clientX - start) * (side === 'left' ? 1 : -1))) }))
    const stop = () => target.removeEventListener('pointermove', drag)
    target.addEventListener('pointermove', drag)
    target.addEventListener('lostpointercapture', stop, { once: true })
  }

  shortcuts.current = event => {
    if (!session || ctl.dialog || menu || event.isComposing || event.keyCode === 229) return
    const element = event.target instanceof Element ? event.target : null
    const text = element?.closest('input,textarea,select,[contenteditable]')
    const targetFocus = element?.closest<HTMLElement>('[data-focus]')?.dataset.focus ?? focus
    const canvasFocus = targetFocus === 'canvas'
    const selected: Target | null = canvasFocus ? node && !unselected ? { type: 'node', id: node.id } : null
      : tree ? { type: 'tree', id: tree.id } : folder ? { type: 'folder', id: folder } : null
    const key = event.key
    const lower = key.toLowerCase()
    let action: (() => void) | undefined
    if (event.ctrlKey && lower === 'f') action = search
    else if (event.ctrlKey && lower === 's') action = saveNow
    else if (text) return
    else if (event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey && /^Digit[0-4]$/.test(event.code)) {
      if (node && !unselected && element?.closest('.canvas') && !element.closest('.canvas-controls')) {
        const value = masteryLevels[Number(event.code.at(-1))].value
        action = () => { if (!event.repeat) changeMastery(node.id, value) }
      }
    }
    else if (event.ctrlKey && (lower === 'z' || lower === 'y')) action = () => changeHistory(lower === 'y' || event.shiftKey ? 'redo' : 'undo')
    else if (targetFocus === 'outline') return
    else if (event.ctrlKey && (lower === 'c' || lower === 'x') && selected) action = () => copy(selected, lower === 'c' ? 'copy' : 'cut')
    else if (event.ctrlKey && lower === 'v') action = () => paste(canvasFocus ? node?.id ?? tree?.rootId ?? null : folder, canvasFocus ? 'node' : 'directory')
    else if (event.ctrlKey && key === '0' && tree) action = () => canvas.current?.reset()
    else if (key === 'F2' && selected) action = () => renameTarget(selected)
    else if (key === 'Delete' && selected && (selected.type !== 'node' || node?.parentId)) action = () => deleteTarget(selected)
    else if (canvasFocus && element?.closest('.canvas') && !element.closest('.canvas-controls,.node-fold')) {
      if (!node || unselected) {
        if (key.startsWith('Arrow') && tree?.rootId) action = () => pickNode(tree.rootId, true)
      }
      else if (key === 'Tab' && !event.shiftKey) action = () => createNode(node.id)
      else if (key === 'Enter' && node.parentId) action = () => createNode(node.id, true)
      else if (key.startsWith('Arrow')) action = () => {
        const id = canvas.current?.step(key)
        if (id) pickNode(id, true)
      }
      else if (key === 'Escape') action = () => pickNode(null)
    }
    if (action) { event.preventDefault(); action() }
  }
  closeAction.current = () => void ctl.run(async () => {
    await ctl.flushView()
    await api.session('close')
    await getCurrentWindow().destroy()
  }, { whenBusy: 'close' })

  useEffect(() => {
    const listener = (event: KeyboardEvent) => shortcuts.current(event)
    window.addEventListener('keydown', listener)
    if (!isDesktop) return () => window.removeEventListener('keydown', listener)
    const cleanup = getCurrentWindow().onCloseRequested(event => { event.preventDefault(); closeAction.current() })
    return () => { window.removeEventListener('keydown', listener); void cleanup.then(unlisten => unlisten()).catch(() => {}) }
  }, [])

  useEffect(() => {
    if (!isDesktop || !session) return
    const desktop = getCurrentWindow()
    let alive = true
    const identity = session.token
    const saved = session.view.window
    async function report() {
      try {
        if (!alive || ctl.state.current.current?.token !== identity || await desktop.isMaximized()) return
        const [position, size] = await Promise.all([desktop.outerPosition(), desktop.innerSize()])
        if (alive && ctl.state.current.current?.token === identity) ctl.view(view => ({ ...view,
          window: { x: position.x, y: position.y, width: size.width, height: size.height } }))
      } catch { /* Window geometry is optional if the desktop API is unavailable. */ }
    }
    const subscriptions = [desktop.onMoved(report), desktop.onResized(report)]
    if (saved) void availableMonitors().then(async monitors => {
      const active = monitors.find(monitor => saved.x >= monitor.position.x && saved.y >= monitor.position.y
        && saved.x + 180 < monitor.position.x + monitor.size.width && saved.y + 120 < monitor.position.y + monitor.size.height)
      if (!active || !alive) return
      await desktop.setSize(new PhysicalSize(Math.min(saved.width, active.size.width), Math.min(saved.height, active.size.height)))
      if (alive) await desktop.setPosition(new PhysicalPosition(saved.x, saved.y))
    }).catch(() => {})
    return () => { alive = false; for (const subscription of subscriptions) void subscription.then(stop => stop()).catch(() => {}) }
  }, [session?.token])

  const saveText = { saved: '已保存', pending: '待保存', saving: '保存中', failed: '保存失败' }[ctl.save.kind]
  const treeCount = tree ? Math.max(0, (index.byTree.get(tree.id)?.length ?? 0) - 1) : 0
  const latest = ctl.latestBackup
  const backupStatus = latest ? '最近备份 ' + new Date(latest.createdAt).toLocaleString('zh-CN', {
    month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) + ' · ' + (latest.revision === session?.revision ? '内容已备份' : '此后有内容变更')
    : latest === null ? '尚无可用备份' : '查看备份'
  const breadcrumbs = directoryPath(index, tree ? tree.id : folder)
  return <div className={'app ' + (session?.settings.appearance === 'dark' ? 'dark' : '')}>
    {session && browser ? <>
      <header className="topbar">
        <div className="brand-lockup"><span className="brand-icon"><GitFork size={19} /></span><span>KnowAtlas</span></div>
        <div className="top-divider" />
        <button className="workspace-switch" onClick={workspaceMenu} title={session.identity.name} aria-haspopup="menu">
          <FolderOpen size={16} /><span>{session.identity.name}</span><ChevronDown size={14} /></button>
        <div className="spacer" />
        <button className="search-trigger" onClick={() => search()} title="搜索 (Ctrl+F)"><Search size={16} /><span>搜索知识</span><kbd>Ctrl F</kbd></button>
        <button className="top-button" onClick={overview} title="知识概览"><BarChart3 size={17} /><span>概览</span></button>
        <button className="top-button" onClick={settings} title="设置"><Settings2 size={17} /><span>设置</span></button>
      </header>
      <div className="workspace-body">
        {!browser.hideLeft && <aside className="left-pane" style={{ width: browser.left }}>
          <header className="pane-head"><h2>知识目录</h2>
            <button className="icon" aria-label="新建" title="新建" onClick={event => directoryMenu(event, folder ? index.items.get(folder) : undefined, true)}><Plus /></button>
            <button className="icon" title="折叠知识目录" aria-label="折叠知识目录" onClick={() => ctl.view(view => ({ ...view, hideLeft: true }))}><PanelLeft /></button>
          </header>
          <Directory index={index} view={browser} pick={pickDirectory} toggle={toggleFolder} context={directoryMenu}
            move={(item, parent, after) => moveDirect({ type: item.kind, id: item.id }, parent, after)} />
          {tree?.rootId && <TreeOutline key={tree.id} index={index} root={tree.rootId} selected={unselected ? null : node?.id ?? null}
            shown={browser.showOutline} toggle={() => ctl.view(view => ({ ...view, showOutline: !view.showOutline }))}
            locate={id => void ctl.run(() => showNode(id, 'center'), { whenBusy: 'navigate' })} />}
          <div className="pane-bottom"><span>工作区</span><button className="icon" title="工作区菜单" aria-label="工作区菜单" onClick={workspaceMenu}><Ellipsis /></button></div>
          <div className="pane-resize right-edge" onPointerDown={event => sidebarResize(event, 'left')} />
        </aside>}
        <main className="center-pane">
          <header className="breadcrumb-bar">
            {browser.hideLeft && <button className="icon" title="显示知识目录" aria-label="显示知识目录" onClick={() => ctl.view(view => ({ ...view, hideLeft: false }))}><PanelLeft /></button>}
            <div className="breadcrumbs">
              <button className="text-button" onClick={() => pickDirectory(null)}>工作区</button>
              {breadcrumbs.map(item => <span key={item.id}><ChevronRight size={13} />
                <button className="text-button" title={item.name} onClick={() => pickDirectory(item.id)}>{item.kind === 'tree' ? <MathText text={item.name} /> : item.name}</button></span>)}
            </div>
            <div className="spacer" />
            <button className="icon" disabled={!ctl.screen.history.undo.length && ctl.save.kind === 'saved'}
              aria-label="撤销" title="撤销 (Ctrl+Z)" onClick={() => changeHistory('undo')}><Undo2 /></button>
            <button className="icon" disabled={!ctl.screen.history.redo.length} aria-label="重做" title="重做 (Ctrl+Y)"
              onClick={() => changeHistory('redo')}><Redo2 /></button>
            {tree && <button className="icon" aria-label="画布菜单" title="画布菜单" onClick={event => canvasMenu(event, null)}><Ellipsis /></button>}
            {browser.hideRight && <button className="icon" title="显示节点属性" aria-label="显示节点属性"
              onClick={() => ctl.view(view => ({ ...view, hideRight: false }))}><PanelRight /></button>}
          </header>
          {tree?.rootId && selectedTree ? <div className="map-frame">
            <Canvas key={tree.id} ref={canvas} index={index} root={tree.rootId} view={unselected ? { ...selectedTree, selected: '' } : selectedTree}
              theme={session.theme} update={partial => updateTree(tree.id, partial)} select={pickNode}
              masteryFilter={{ values: masteryFilters[tree.id] ?? unfiltered,
                change: values => setMasteryFilters(filters => ({ ...filters, [tree.id]: values })) }}
              minimap={{ shown: browser.showMinimap, toggle: () => ctl.view(view => ({ ...view, showMinimap: !view.showMinimap })) }}
              rename={id => renameTarget({ type: 'node', id })} toggle={toggleBranch} context={canvasMenu}
              drop={(id, parent, after) => moveDirect({ type: 'node', id }, parent, after)} note={ctl.notify} />
            {!treeCount && <div className="root-hint"><button className="text-button" onClick={() => createNode(tree.rootId!)}><Plus size={15} /> 添加首个子节点</button><kbd>Tab</kbd></div>}
          </div> : <FolderPage index={index} id={folder} name={folder ? index.items.get(folder)?.name ?? session.identity.name : session.identity.name}
            colors={session.theme.mastery.colors} pick={pickDirectory} create={kind => createItem(kind)} find={search} />}
        </main>
        {!browser.hideRight && <aside className="right-pane" style={{ width: browser.right }}>
          <div className="pane-resize left-edge" onPointerDown={event => sidebarResize(event, 'right')} />
          <header className="pane-head"><h2>节点属性</h2>
            <button className="icon" title="折叠节点属性" aria-label="折叠节点属性" onClick={() => ctl.view(view => ({ ...view, hideRight: true }))}><PanelRight /></button>
          </header>
          <Inspector node={unselected ? undefined : node} selection={unselected ? null : node?.id ?? null}
            index={index} controller={ctl} colors={session.theme.mastery.colors} changeMastery={changeMastery} />
        </aside>}
      </div>
      <footer className="status-bar">
        <span className={'save-indicator ' + ctl.save.kind} role="status" title={ctl.save.error}>
          {ctl.save.kind === 'saved' ? <Check size={14} /> : ctl.save.kind === 'failed' ? <CircleAlert size={14} /> : <span className="status-dot" />}{saveText}</span>
        {ctl.save.kind === 'failed' && <>
          <button className="text-button" onClick={saveNow}>重试或放弃</button>
          <span className="status-error" title={ctl.save.error}>{ctl.save.error}</span>
        </>}
        {ctl.viewNotice && <span className="status-error" title={ctl.viewNotice}>{ctl.viewNotice}</span>}
        <button className="text-button backup-summary" onClick={() => restore()} title={backupStatus}
          aria-label={'查看工作区备份，' + backupStatus}><Archive size={13} /><span>{backupStatus}</span></button>
        {ctl.backupNotice && <span className="backup-indicator" title={ctl.backupNotice}>{ctl.backupNotice}</span>}
        <div className="spacer" />
        {tree && <span>{treeCount} 个知识节点</span>}
      </footer>
    </> : <Startup open={() => openWorkspace()} create={() => openWorkspace(true)} restore={standalone}
      importWorkspace={() => importJson(null, null, true)} busy={ctl.busy} />}
    {ctl.busy && <div className="operation-indicator" role="status">正在处理…</div>}
    {ctl.notice && <div className="toast" role="status"><span>{ctl.notice}</span><button className="icon" onClick={() => ctl.notify('')} aria-label="关闭提示"><X /></button></div>}
    {menu && <PopupMenu x={menu.x} y={menu.y} entries={menu.entries} close={() => setMenu(undefined)} />}
    {ctl.dialog && <Modal key={ctl.dialog.id} spec={ctl.dialog.spec} resolve={ctl.dialog.resolve} />}
  </div>
}
