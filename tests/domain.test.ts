import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { exportExchange, importContent, parseExchange, prepareImport, strictJson, validateTheme } from '../src/exchange'
import { layout, visibleNodes } from '../src/layout'
import { countMastery, matchMastery } from '../src/mastery'
import { addItem, addNode, copyInto, editMastery, indexContent, move, nameOf, remove, rename, type Content } from '../src/model'
import { branchCollapse, cleanView, defaultView, nextHistory, record, type History } from '../src/store'
import { light } from '../src/theme'
import { applyContentPatch, contentPatch, diffContent } from '../src/changes'
import { appendOutline, markdownOutline, parseOutline } from '../src/outline'
import { scopeContents, searchContent, type SearchScope } from '../src/search'

const empty = (): Content => ({ items: [], nodes: [] })
const wrapped = (kind: string, payload: unknown) => JSON.stringify({ format: 'KnowAtlas', formatVersion: 1, kind, payload })

test('indented outlines validate sibling names and append one ordered forest', () => {
  const data = empty()
  const index = indexContent(data)
  const root = addItem(data, index, 'tree', null, '树').rootId!
  addNode(data, index, root, 'Café')
  const before = structuredClone(data)
  for (const outline of ['已读\nCafe\u0301', 'A\n  B\n    C\n   D', 'A\n  重名\n  重名', 'A\n  - ']) {
    assert.throws(() => appendOutline(data, index, root, outline), /第 \d+ 行/)
    assert.deepEqual(data, before)
  }
  const source = '    - 微积分 $I$\r\n\t\t1. 定义\n\t\t\t示例\n\n\t\t2. 定理\n    - 线性代数\n        定义'
  assert.deepEqual(parseOutline(source).rows.map(r => r.depth), [0, 1, 2, 1, 0, 1])
  const { count, first } = appendOutline(data, index, root, source)
  assert.equal(count, 6)
  assert.deepEqual(index.children.get(first)!.map(n => n.name), ['定义', '定理'])
  assert(data.nodes.slice(before.nodes.length).every(n => n.mastery === null))
  const change = diffContent(before, data)
  assert.deepEqual(applyContentPatch(data, contentPatch(change, 'before')), before)
  const entry = index.nodes.get(first)!
  entry.description = '行内 $\\alpha_n$\n$$\nf(x) = x^2\n$$'
  entry.tags = ['数学', '复习']
  entry.mastery = 2
  const md = markdownOutline(index, first)
  assert(md.startsWith('# 微积分 $I$\n\n掌握程度：L2 · 基本理解　·　标签：数学、复习'))
  assert(md.includes('> 行内 $\\alpha_n$\n> $$\n> f(x) = x^2\n> $$'))
  assert(md.includes('\n- 定义\n') && md.includes('\n  - 示例\n') && !md.includes('线性代数'))
  const special = addNode(data, index, first, '1. [定理] $\\text{a\\_b}$ #')
  special.tags = ['分类[甲]', '标签<乙>']
  const escaped = markdownOutline(index, first)
  assert(escaped.includes('- 1\\. \\[定理\\] $\\text{a\\_b}$ \\#\n'))
  assert(escaped.includes('标签：分类\\[甲\\]、标签\\<乙\\>'))
})

test('mastery results agree with statistics and compose with text, tags and scope', () => {
  const data = empty(), index = indexContent(data)
  const folder = addItem(data, index, 'folder', null, '课程')
  const inner = addItem(data, index, 'folder', folder.id, '专题')
  const tree = addItem(data, index, 'tree', inner.id, '甲')
  const second = addItem(data, index, 'tree', folder.id, '乙')
  const outside = addItem(data, index, 'tree', null, '丙')
  const branch = addNode(data, index, tree.rootId!, '矩阵')
  const leaf = addNode(data, index, branch.id, '子节点')
  const other = addNode(data, index, second.rootId!, '另一分支')
  const cross = addNode(data, index, outside.rootId!, '目录外')
  for (const n of [index.nodes.get(tree.rootId!)!, branch, leaf, other, cross]) n.mastery = 2
  leaf.description = '高斯消元'
  leaf.tags = ['重点']
  addNode(data, index, tree.rootId!, '未评级')
  const location = { folder: folder.id, tree: tree.id, node: branch.id }
  for (const scope of ['workspace', 'folder', 'tree', 'branch'] as SearchScope[]) {
    const search = (term = '', tag = '') => searchContent(scopeContents(index, scope, location), term, tag, 2)
    assert.equal(search().length, countMastery(scopeContents(index, scope, location).nodes)[2])
    assert.deepEqual(search('高斯', '重点'), [{ type: 'node', id: leaf.id }])
    assert(!search().some(hit => hit.id === tree.rootId))
  }
  assert.equal(searchContent(scopeContents(index, 'workspace', location), '', '', 2).length, 4)
  assert.equal(searchContent(scopeContents(index, 'folder', location), '', '', 2).length, 3)
  assert.equal(searchContent(scopeContents(index, 'tree', location), '', '', null).length, 1)
})

test('mastery is independent per node and survives copying and JSON exchange', () => {
  const data = empty()
  const index = indexContent(data)
  const input = parseExchange(wrapped('tree', { root: { name: '主题', mastery: 4,
    children: [{ name: '分支', children: [{ name: '叶节点', mastery: 3 }] }] } }))
  assert(input.kind === 'tree')
  const plan = prepareImport(input, index, null, null)
  const [tree] = importContent(data, index, plan.target, plan.roots, [{ name: '主题', skip: false }])
  const [root, branch, leaf] = data.nodes
  assert.equal(branch.mastery, null)
  assert.equal(editMastery(index, branch.id, null), false)
  assert.deepEqual(countMastery(data.nodes), [1, 0, 0, 1, 0])
  assert.deepEqual(matchMastery(index, tree.id, [3])?.ancestors, new Set([branch.id, root.id]))
  const before = structuredClone(data)
  assert.equal(editMastery(index, branch.id, 2), true)
  assert.equal(contentPatch(diffContent(before, data), 'before').nodes[0].mastery, null)
  const copy = copyInto(data, index, indexContent(structuredClone(data)), { type: 'node', id: branch.id }, root.id, '副本')
  assert.equal(index.nodes.get(copy.id)?.mastery, 2)
  assert.equal(index.children.get(copy.id)?.[0].mastery, leaf.mastery)
  const exported = parseExchange(exportExchange('tree', index, '工作区', tree.id, light))
  assert(exported.kind === 'tree')
  assert.equal(exported.payload.root.children[0].children[0].mastery, 3)
  const missing = parseExchange(wrapped('subtree', { name: '未评估', mastery: null }))
  assert(missing.kind === 'subtree' && missing.payload.mastery === null)
  for (const value of [0, 5, -1, 2.5, '3', true, [], {}]) {
    assert.throws(() => parseExchange(wrapped('subtree', { name: '无效', mastery: value })), /payload\.mastery/)
  }
  const theme = validateTheme({ name: '配色', mastery: { display: 'border', colors: { l3: '#009966' } } })
  assert.deepEqual(theme.mastery, { display: 'border', colors: { ...light.mastery.colors, l3: '#009966' } })
  assert.throws(() => validateTheme({ name: '错误', mastery: { colors: null } }), /payload\.mastery\.colors/)
})

test('names, roots, mixed order and cross-tree edits retain the documented relationships', () => {
  const data = empty()
  let index = indexContent(data)
  const folder = addItem(data, index, 'folder', null, ' 主题 ')
  const first = addItem(data, index, 'tree', null, '主题')
  const second = addItem(data, index, 'tree', folder.id, '另一棵树')
  const branch = addNode(data, index, first.rootId!, 'Cafe\u0301')
  const descendant = addNode(data, index, branch.id, 'Café')
  const later = addNode(data, index, first.rootId!, 'café')
  assert.equal(nameOf('　Cafe\u0301 '), 'Café')
  assert.throws(() => nameOf('标题\u2028正文'), /一行/)
  assert.throws(() => addNode(data, index, first.rootId!, 'Café'), /同名/)
  assert.throws(() => move(index, { type: 'node', id: branch.id }, descendant.id), /后代/)
  assert.throws(() => move(index, { type: 'folder', id: folder.id }, folder.id), /自身/)
  assert.equal(move(index, { type: 'node', id: later.id }, first.rootId!, null), true)
  assert.equal(later.order, 0)
  assert.equal(rename(index, { type: 'node', id: first.rootId! }, '新名称'), true)
  assert.equal(first.name, '新名称')
  index = indexContent(data)
  assert.equal(move(index, { type: 'node', id: branch.id }, second.rootId!), true)
  assert.equal(descendant.treeId, second.id)
  assert.equal(descendant.parentId, branch.id)
  index = indexContent(data)
  const clone = copyInto(data, index, indexContent(structuredClone(data)), { type: 'node', id: branch.id }, first.rootId!, '复制品')
  assert.notEqual(clone.id, branch.id)
  assert.notEqual(index.children.get(clone.id)![0].id, descendant.id)
  remove(data, index, { type: 'folder', id: folder.id })
  assert(!indexContent(data).nodes.has(branch.id))
  assert(indexContent(data).nodes.has(clone.id))
})

test('all six v0.1.3 exchange examples validate and content examples round-trip', () => {
  const source = readFileSync(new URL('../docs/v0.1.3/05_工作区_存储与导入导出.md', import.meta.url), 'utf8')
  const examples = [...source.matchAll(/```json\r?\n([\s\S]*?)\r?\n```/g)]
  assert.equal(examples.length, 6)
  for (const example of examples) {
    const exchange = parseExchange(example[1])
    if (exchange.kind === 'theme') {
      assert.equal(exchange.payload.layout.maxNodeWidth, 260)
      continue
    }
    const data = empty()
    const index = indexContent(data)
    const receiver = addItem(data, index, 'tree', null, '接收树')
    const plan = prepareImport(exchange, index, null, receiver.rootId)
    const imported = importContent(data, index, plan.target, plan.roots, plan.roots.map(root => ({ name: root.name, skip: false })))
    const after = indexContent(data)
    for (const target of imported) {
      const written = exportExchange(target.type === 'node' ? 'subtree' : target.type, after, '测试', target.id, light)
      assert.equal(parseExchange(written).unknown.length, 0)
    }
  }
})

test('exchange parser rejects duplicate keys, bad UTF, invalid dates, limits and normalized duplicate tags', () => {
  assert.throws(() => strictJson('{"extra":{"\u0061":0,"a":1}}'), /extra.a.*重复/)
  assert.throws(() => strictJson('{"x":"\\uD800"}'), /x.*代理项/)
  assert.throws(() => strictJson('{"x":1e1000}'), /有限/)
  assert.throws(() => strictJson('{"x": [0,]}'), /无效/)
  assert.throws(() => strictJson('\uFEFF\uFEFF{}'), /无效/)
  assert.throws(() => strictJson('['.repeat(257) + '0' + ']'.repeat(257)), /嵌套深度/)
  assert.throws(() => parseExchange(wrapped('tree', { root: { name: '根', tags: ['é', 'e\u0301'] } })), /payload.root.tags\[1\].*重名/)
  assert.throws(() => parseExchange(wrapped('tree', { createdAt: '2025-02-29T12:30:00Z', root: { name: '根' } })), /createdAt/)
  assert.throws(() => parseExchange(wrapped('tree', { root: null })), /payload.root/)
  assert.throws(() => parseExchange(wrapped('workspace', { name: '库' })), /payload.items/)
  assert.throws(() => parseExchange(wrapped('theme', { name: '极端', node: { radius: null } })), /payload.node.radius/)
  assert.equal(parseExchange(wrapped('tree', { root: { name: '根', future: true } })).unknown[0], 'payload.root.future')
})

test('byte and entity import limits apply before mounting anything', () => {
  assert.throws(() => strictJson('"' + 'x'.repeat(32 * 1024 * 1024) + '"'), /32 MiB/)
  const children = Array.from({ length: 100_000 }, (_, i) => ({ name: String(i) }))
  assert.throws(() => parseExchange(wrapped('subtree', { name: 'root', children })), /100,000/)
})

test('import preserves ordering and formula source while skipping only declared conflicts', () => {
  const data = empty()
  let index = indexContent(data)
  const original = addItem(data, index, 'tree', null, '重名')
  index = indexContent(data)
  const plan = parseExchange(wrapped('workspace', { name: '来源', items: [
    { type: 'tree', value: { root: { name: '重名', children: [{ name: '后代' }] } } },
    { type: 'tree', value: { root: { name: '公式', description: '  $\\alpha$\n$$x^2$$  ' } } },
  ] }))
  assert.equal(plan.kind, 'workspace')
  const pending = prepareImport(plan as Exclude<typeof plan, { kind: 'theme' }>, index, null, null)
  assert.deepEqual(pending.roots.map(root => root.conflict), [true, false])
  const imported = importContent(data, index, pending.target, pending.roots, [
    { name: '重名', skip: true }, { name: '公式', skip: false },
  ])
  const result = parseExchange(exportExchange('tree', indexContent(data), '现有工作区', imported[0].id, light))
  if (result.kind !== 'tree') assert.fail('expected tree')
  assert.equal(result.payload.root.description, '  $\\alpha$\n$$x^2$$  ')
  assert.equal(data.nodes.length, 2)
  assert(data.items.some(item => item.id === original.id))
})

test('fifteen successful logical commands fit in the two history stacks', () => {
  let data = empty()
  let history: History = { undo: [], redo: [] }
  for (let i = 0; i < 20; i++) {
    const next = structuredClone(data)
    addItem(next, indexContent(next), 'folder', null, String(i))
    history = record(history, diffContent(data, next))
    data = next
  }
  assert.equal(history.undo.length, 15)
  for (let i = 0; i < 15; i++) {
    const change = history.undo.at(-1)!
    assert.equal(change.items.length, 1)
    data = applyContentPatch(data, contentPatch(change, 'before'))
    history = nextHistory(history, 'undo')
  }
  assert.equal(data.items.length, 5)
  assert.equal(history.redo.length, 15)
  for (let i = 0; i < 15; i++) {
    data = applyContentPatch(data, contentPatch(history.redo.at(-1)!, 'after'))
    history = nextHistory(history, 'redo')
  }
  assert.equal(data.items.length, 20)
  assert.equal(history.redo.length, 0)
})

test('history retains only changed rows and restores all branch fields in both directions', () => {
  const before = empty()
  const index = indexContent(before)
  const tree = addItem(before, index, 'tree', null, '资料')
  const parent = addNode(before, index, tree.rootId!, '分支')
  const child = addNode(before, index, parent.id, '细节')
  child.description = '示例 $$x^2$$'
  child.tags = ['基础']
  for (let i = 0; i < 30; i++) addNode(before, index, tree.rootId!, '无关 ' + i)

  const after = structuredClone(before)
  remove(after, indexContent(after), { type: 'node', id: parent.id })
  const change = diffContent(before, after)
  assert.deepEqual(change.items, [])
  assert.deepEqual(change.nodes.map(row => row.before?.id), [parent.id, child.id])
  assert.deepEqual(applyContentPatch(before, contentPatch(change, 'after')), after)
  const restored = indexContent(applyContentPatch(after, contentPatch(change, 'before')))
  assert.deepEqual(restored.nodes.get(child.id), child)
  assert.deepEqual(restored.children.get(tree.rootId!)?.map(node => node.id), index.children.get(tree.rootId!)?.map(node => node.id))
})

test('folding keeps nested state and extreme measured boxes do not overlap in four layouts', () => {
  const data = empty()
  const index = indexContent(data)
  const item = addItem(data, index, 'tree', null, '根')
  for (let i = 0; i < 5; i++) {
    const parent = addNode(data, index, item.rootId!, '分支 ' + i)
    for (let k = 0; k < 5; k++) addNode(data, index, parent.id, '子级 ' + k)
  }
  const branch = index.children.get(item.rootId!)![0]
  const extreme = validateTheme({ name: '极端', layout: { maxNodeWidth: 120, paddingX: 48, paddingY: 48, layerGap: 16, siblingGap: 4 },
    rootNode: { borderWidth: 8, fontSize: 48 }, node: { borderWidth: 8, fontSize: 48 } })
  assert.equal(extreme.layout.maxNodeWidth + 2 * extreme.layout.paddingX + 2 * extreme.node.borderWidth, 232)
  const entries = visibleNodes(index, item.rootId!, [])
  for (const direction of ['left', 'right', 'down', 'both'] as const) {
    const sizes = new Map(entries.map(({ node }, i) => [node.id, { width: 232 + (i % 2) * 27, height: 176 + (i % 3) * 65 }]))
    const rendered = layout(entries, sizes, direction, 16, 4)
    const boxes = [...rendered.nodes.values()]
    assert.equal(rendered.edges.length, data.nodes.length - 1)
    for (let i = 0; i < boxes.length; i++) for (const b of boxes.slice(i + 1)) {
      const a = boxes[i]
      assert(a.x + a.width <= b.x || b.x + b.width <= a.x || a.y + a.height <= b.y || b.y + b.height <= a.y)
    }
  }
  const view = { selected: index.children.get(branch.id)![0].id, collapsed: [item.rootId!], viewport: null, layout: 'right' as const }
  const sanitized = cleanView({ ...defaultView, tree: item.id, trees: { [item.id]: view } }, index)
  assert.equal(cleanView({}, index).showMinimap, false)
  assert.equal(cleanView({ showMinimap: 'false' }, index).showMinimap, false)
  assert.equal(cleanView({ showMinimap: true }, index).showMinimap, true)
  assert.equal(sanitized.trees[item.id].selected, item.rootId)
  assert(branchCollapse(index, item.rootId!, view, true).includes(branch.id))
  assert.equal(visibleNodes(index, item.rootId!, view.collapsed).length, 1)
})
