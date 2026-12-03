import { MAX_IMPORT_BYTES, MAX_IMPORT_ENTITIES } from './exchange'
import { splitFormula } from './formulaText'
import { visibleNodes } from './layout'
import { masteryLevel } from './mastery'
import { addNode, nameOf, type Content, type Id, type Index } from './model'

type OutlineRow = { name: string; parent: number | null; depth: number; line: number; conflict: boolean }
type OutlinePreview = { rows: OutlineRow[]; error?: string }

export function parseOutline(text: string, existingNames: Iterable<string> = []): OutlinePreview {
  const rows: OutlineRow[] = []
  if (new TextEncoder().encode(text).byteLength > MAX_IMPORT_BYTES) return { rows, error: '大纲超出 32 MiB' }
  const rootNames = new Set(existingNames)
  const stack: { column: number; row: number; children: Set<string> }[] = []
  let error: string | undefined
  for (const [offset, source] of text.split(/\r\n|[\n\r\u0085\u2028\u2029]/u).entries()) {
    if (!source.trim()) continue
    const line = offset + 1
    const indent = source.match(/^[ \t]*/u)![0]
    let column = 0
    for (const char of indent) column += char === '\t' ? 4 - column % 4 : 1
    if (stack.length && column < stack[stack.length - 1].column) {
      while (stack.length && column < stack[stack.length - 1].column) stack.pop()
      if (stack.at(-1)?.column !== column) return { rows, error: '第 ' + line + ' 行的缩进需要与上层对齐' }
    }
    if (stack.at(-1)?.column === column) stack.pop()
    const title = source.slice(indent.length).replace(/^(?:[-*+]|\d+[.)])[ \t]+/u, '')
    if (!title.trim()) return { rows, error: '第 ' + line + ' 行缺少节点名称' }
    if (rows.length >= MAX_IMPORT_ENTITIES) return { rows, error: '一次最多添加 100,000 个节点' }
    const name = nameOf(title)
    const parent = stack.at(-1)
    const siblings = parent?.children ?? rootNames
    const conflict = siblings.has(name)
    if (conflict) error ??= '第 ' + line + ' 行的「' + name + '」与同级节点重名，请修改后再添加'
    siblings.add(name)
    rows.push({ name, parent: parent?.row ?? null, depth: stack.length, line, conflict })
    stack.push({ column, row: rows.length - 1, children: new Set() })
  }
  return { rows, error }
}

export function appendOutline(data: Content, index: Index, parent: Id, text: string) {
  const { rows, error } = parseOutline(text, index.childNames.get(parent))
  if (error || !rows.length) throw new Error(error ?? '请粘贴大纲')
  const ids: Id[] = []
  for (const row of rows) {
    ids.push(addNode(data, index, row.parent === null ? parent : ids[row.parent], row.name).id)
  }
  return { first: ids[0], count: ids.length }
}

const escapeMarkdown = (text: string) => text.replace(/[\\`*_{}\[\]<>#|$&~]/gu, '\\$&')

function markdownTitle(text: string) {
  return splitFormula(text, false).map(part => part.source ?? escapeMarkdown(part.text)).join('')
    .replace(/^\d{1,9}[.)](?=\s|$)|^[-+](?=\s|$)|^-(?=-)/u, lead => lead.slice(0, -1) + '\\' + lead.slice(-1))
}

export function markdownOutline(index: Index, root: Id): string {
  if (!index.nodes.has(root)) throw new Error('要导出的知识节点已不存在')
  const lines: string[] = []
  for (const { node, depth } of visibleNodes(index, root, [])) {
    const indent = '  '.repeat(depth)
    lines.push((depth ? indent.slice(2) + '- ' : '# ') + markdownTitle(node.name), '')
    const level = masteryLevel(node.mastery)
    const rating = node.mastery ? level.mark + ' · ' + level.label : level.label
    lines.push(indent + '掌握程度：' + rating + (node.tags.length ? '　·　标签：' + node.tags.map(escapeMarkdown).join('、') : ''), '')
    if (node.description) {
      for (const line of node.description.split(/\r\n|[\r\n]/u)) lines.push(indent + (line ? '> ' + line : '>'))
      lines.push('')
    }
  }
  return lines.join('\n')
}
