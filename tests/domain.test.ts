import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { exportExchange, importContent, parseExchange, prepareImport, strictJson, validateTheme } from '../src/exchange'
import { layout, visibleNodes } from '../src/layout'
import { addItem, addNode, copyInto, indexContent, move, nameOf, remove, rename, type Content } from '../src/model'
import { branchCollapse, cleanView, defaultView, nextHistory, record } from '../src/store'
import { light } from '../src/theme'

const empty = (): Content => ({ items: [], nodes: [] })
const wrapped = (kind: string, payload: unknown) => JSON.stringify({ format: 'KnowAtlas', formatVersion: 1, kind, payload })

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
  let history: { undo: Content[]; redo: Content[] } = { undo: [], redo: [] }
  for (let i = 0; i < 20; i++) {
    const next = structuredClone(data)
    addItem(next, indexContent(next), 'folder', null, String(i))
    history = record(history, data)
    data = next
  }
  assert.equal(history.undo.length, 15)
  for (let i = 0; i < 15; i++) {
    const previous = history.undo.at(-1)!
    history = nextHistory(history, data, 'undo')
    data = previous
  }
  assert.equal(data.items.length, 5)
  assert.equal(history.redo.length, 15)
  assert.equal(record(history, data).redo.length, 0)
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
  assert.equal(sanitized.trees[item.id].selected, item.rootId)
  assert(branchCollapse(index, item.rootId!, view, true).includes(branch.id))
  assert.equal(visibleNodes(index, item.rootId!, view.collapsed).length, 1)
})
