import { addItem, addNode, nameOf, type Content, type Id, type Index, type Item, type Node, type Parent } from './model'
import { isMastery, type Mastery } from './mastery'
import { fields, groups, light, type Rule, type Theme } from './theme'

export const MAX_IMPORT_BYTES = 32 * 1024 * 1024
const DEPTH_LIMIT = 256
export const MAX_IMPORT_ENTITIES = 100_000

type ObjectValue = Record<string, unknown>
type PackageNode = { name: string; description: string; tags: string[]; mastery: Mastery; children: PackageNode[] }
type PackageTree = { root: PackageNode }
type PackageFolder = { name: string; items: PackageItem[] }
type PackageItem = { type: 'tree'; value: PackageTree } | { type: 'folder'; value: PackageFolder }
type Payload =
  | { kind: 'workspace' | 'folder'; payload: PackageFolder }
  | { kind: 'tree'; payload: PackageTree }
  | { kind: 'subtree'; payload: PackageNode }
  | { kind: 'theme'; payload: Theme }

export type Exchange = Payload & { count: number; unknown: string[]; tags: string[] }

function failure(path: string, problem: string): never {
  throw new Error((path || 'JSON') + ' · ' + problem)
}

function field(path: string, name: string) {
  if (!/^[A-Za-z_][A-Za-z_0-9]*$/.test(name)) return path + '[' + JSON.stringify(name) + ']'
  return path ? path + '.' + name : name
}

/** Parse once while retaining duplicate-key detection and limiting all container depths. */
export function strictJson(source: string): unknown {
  const text = source.replace(/^\uFEFF/, '')
  if (new TextEncoder().encode(text).byteLength > MAX_IMPORT_BYTES) failure('', '文件超出 32 MiB')
  let cursor = 0
  const whitespace = /[\x20\t\r\n]*/y
  const token = /"(?:[^"\\\x00-\x1f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null/y
  const spaced = () => {
    whitespace.lastIndex = cursor
    whitespace.exec(text)
    cursor = whitespace.lastIndex
  }
  const primitive = (path: string): unknown => {
    token.lastIndex = cursor
    const found = token.exec(text)
    if (!found) failure(path, '无效 JSON，字符偏移 ' + cursor)
    cursor = token.lastIndex
    const parsed: unknown = JSON.parse(found[0])
    if (typeof parsed === 'string' && /[\uD800-\uDFFF]/u.test(parsed)) failure(path, '包含未配对的 Unicode 代理项')
    if (typeof parsed === 'number' && !Number.isFinite(parsed)) failure(path, '数值超出有限范围')
    return parsed
  }
  const value = (path: string, depth: number): unknown => {
    spaced()
    const start = text[cursor]
    if (start !== '[' && start !== '{') return primitive(path)
    if (depth > DEPTH_LIMIT) failure(path, 'JSON 容器嵌套深度超出 256')
    cursor++
    spaced()
    if (start === '[') {
      const result: unknown[] = []
      if (text[cursor] !== ']') {
        while (true) {
          result.push(value(path + '[' + result.length + ']', depth + 1))
          spaced()
          if (text[cursor] !== ',') break
          cursor++
        }
      }
      if (text[cursor++] !== ']') failure(path, '缺少 ]')
      return result
    }

    const result: ObjectValue = Object.create(null)
    if (text[cursor] !== '}') {
      while (true) {
        spaced()
        if (text[cursor] !== '"') failure(path, '对象字段须使用双引号')
        const key = primitive(path) as string
        const child = field(path, key)
        if (Object.hasOwn(result, key)) failure(child, '字段重复')
        spaced()
        if (text[cursor++] !== ':') failure(child, '缺少冒号')
        result[key] = value(child, depth + 1)
        spaced()
        if (text[cursor] !== ',') break
        cursor++
      }
    }
    if (text[cursor++] !== '}') failure(path, '缺少 }')
    return result
  }
  const parsed = value('', 1)
  spaced()
  if (cursor !== text.length) failure('', '根对象后存在多余数据')
  return parsed
}

function object(value: unknown, path: string, keys: string[], unknown: string[]): ObjectValue {
  if (!value || typeof value !== 'object' || Array.isArray(value)) failure(path, '必须是对象')
  for (const key of Object.keys(value)) {
    if (!keys.includes(key)) unknown.push(field(path, key))
  }
  return value as ObjectValue
}

function required(record: ObjectValue, key: string, path: string) {
  if (!Object.hasOwn(record, key)) failure(field(path, key), '缺少必填字段')
  return record[key]
}

function string(value: unknown, path: string): string {
  if (typeof value !== 'string') failure(path, '必须是字符串')
  return value
}

function array(value: unknown, path: string): unknown[] {
  if (!Array.isArray(value)) failure(path, '必须是数组')
  return value
}

function label(value: unknown, path: string): string {
  const raw = string(value, path)
  try { return nameOf(raw) } catch (error) { return failure(path, String((error as Error).message)) }
}

function utc(value: unknown, path: string) {
  const raw = string(value, path)
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?Z$/.exec(raw)
  if (!match) failure(path, '必须是有效的 ISO 8601 UTC 时间')
  const [, year, month, day, hour, minute, second] = match.map(Number)
  const check = new Date(0)
  check.setUTCFullYear(year, month - 1, day)
  check.setUTCHours(hour, minute, second, 0)
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day ||
      check.getUTCHours() !== hour || check.getUTCMinutes() !== minute || check.getUTCSeconds() !== second) {
    failure(path, '日期或时间无效')
  }
}

const meta = ['id', 'createdAt', 'updatedAt']
function checkMeta(item: ObjectValue, path: string) {
  if (Object.hasOwn(item, 'id')) label(item.id, field(path, 'id'))
  for (const key of ['createdAt', 'updatedAt']) if (Object.hasOwn(item, key)) utc(item[key], field(path, key))
}

function unique(values: Set<string>, key: string, path: string) {
  if (values.has(key)) failure(path, '规范化后同级重名')
  values.add(key)
}

export function validateTheme(raw: unknown, unknown: string[] = [], path = 'payload'): Theme {
  const top = object(raw, path, [...Object.keys(fields), ...Object.keys(groups)], unknown)
  const output = structuredClone(light)
  output.name = label(required(top, 'name', path), field(path, 'name'))
  if (Object.hasOwn(top, 'fontFamily')) output.fontFamily = label(top.fontFamily, field(path, 'fontFamily'))
  function applyGroup(input: unknown, groupPath: string, rules: Record<string, Rule>, destination: Record<string, unknown>) {
    const record = object(input, groupPath, Object.keys(rules), unknown)
    for (const [key, descriptor] of Object.entries(rules)) {
      if (!Object.hasOwn(record, key)) continue
      const value = record[key]
      const keyPath = field(groupPath, key)
      if (descriptor.type === 'group') {
        applyGroup(value, keyPath, descriptor.fields, destination[key] as Record<string, unknown>)
        continue
      }
      if (descriptor.type === 'color' && !/^#[\da-f]{6}$/i.test(string(value, keyPath))) failure(keyPath, '颜色格式须为 #RRGGBB')
      if (descriptor.type === 'number' && (typeof value !== 'number' || !Number.isFinite(value) || value < descriptor.min || value > descriptor.max)) {
        failure(keyPath, '必须在 ' + descriptor.min + '–' + descriptor.max + ' 范围内')
      }
      if (descriptor.type === 'select' && (typeof value !== (descriptor.numeric ? 'number' : 'string') || !Object.hasOwn(descriptor.choices, String(value)))) {
        failure(keyPath, '不支持此值')
      }
      destination[key] = value
    }
  }
  for (const [group, settings] of Object.entries(groups)) {
    if (Object.hasOwn(top, group)) {
      applyGroup(top[group], field(path, group), settings.fields, output[group as keyof typeof groups])
    }
  }
  return output
}

export function parseExchange(text: string): Exchange {
  const unknown: string[] = []
  const tags = new Set<string>()
  let count = 0
  const addEntity = (path: string) => { if (++count > MAX_IMPORT_ENTITIES) failure(path, '超出 100,000 个内容实体') }
  const header = object(strictJson(text), '', ['format', 'formatVersion', 'kind', 'exportedAt', 'payload'], unknown)
  if (required(header, 'format', '') !== 'KnowAtlas') failure('format', '必须是 KnowAtlas')
  if (required(header, 'formatVersion', '') !== 1) failure('formatVersion', '仅支持数值版本 1')
  if (Object.hasOwn(header, 'exportedAt')) utc(header.exportedAt, 'exportedAt')
  const kind = required(header, 'kind', '')
  const payload = required(header, 'payload', '')

  function node(raw: unknown, path: string): PackageNode {
    addEntity(path)
    const data = object(raw, path, ['name', 'description', 'tags', 'mastery', 'children', ...meta], unknown)
    checkMeta(data, path)
    const mastery = Object.hasOwn(data, 'mastery') ? data.mastery : null
    if (!isMastery(mastery)) failure(field(path, 'mastery'), '须为 null 或整数 1–4')
    const tagNames = new Set<string>()
    const childNames = new Set<string>()
    return {
      name: label(required(data, 'name', path), field(path, 'name')),
      description: Object.hasOwn(data, 'description') ? string(data.description, field(path, 'description')) : '',
      mastery,
      tags: Object.hasOwn(data, 'tags') ? array(data.tags, field(path, 'tags')).map((raw, offset) => {
        const child = path + '.tags[' + offset + ']'
        const tag = label(raw, child)
        unique(tagNames, tag, child)
        tags.add(tag)
        return tag
      }) : [],
      children: Object.hasOwn(data, 'children') ? array(data.children, field(path, 'children')).map((raw, offset) => {
        const child = path + '.children[' + offset + ']'
        const parsed = node(raw, child)
        unique(childNames, parsed.name, child + '.name')
        return parsed
      }) : [],
    }
  }
  function tree(raw: unknown, path: string): PackageTree {
    addEntity(path)
    const data = object(raw, path, ['root', ...meta], unknown)
    checkMeta(data, path)
    return { root: node(required(data, 'root', path), field(path, 'root')) }
  }
  function folder(raw: unknown, path: string, workspace = false): PackageFolder {
    if (!workspace) addEntity(path)
    const data = object(raw, path, workspace ? ['name', 'items'] : ['name', 'items', ...meta], unknown)
    if (!workspace) checkMeta(data, path)
    const name = label(required(data, 'name', path), field(path, 'name'))
    const names = new Set<string>()
    const items = workspace || Object.hasOwn(data, 'items') ? array(required(data, 'items', path), path + '.items').map((entry, offset): PackageItem => {
      const itemPath = path + '.items[' + offset + ']'
      const data = object(entry, itemPath, ['type', 'value'], unknown)
      const type = required(data, 'type', itemPath)
      const value = required(data, 'value', itemPath)
      if (type === 'folder') {
        const result = folder(value, itemPath + '.value')
        unique(names, 'folder:' + result.name, itemPath + '.value.name')
        return { type, value: result }
      }
      if (type === 'tree') {
        const result = tree(value, itemPath + '.value')
        unique(names, 'tree:' + result.root.name, itemPath + '.value.root.name')
        return { type, value: result }
      }
      return failure(itemPath + '.type', '必须是 folder 或 tree')
    }) : []
    return { name, items }
  }

  let result: Payload
  switch (kind) {
    case 'workspace': result = { kind, payload: folder(payload, 'payload', true) }; break
    case 'folder': result = { kind, payload: folder(payload, 'payload') }; break
    case 'tree': result = { kind, payload: tree(payload, 'payload') }; break
    case 'subtree': result = { kind, payload: node(payload, 'payload') }; break
    case 'theme': result = { kind, payload: validateTheme(payload, unknown) }; break
    default: return failure('kind', '不支持此交换类型')
  }
  return { ...result, count, unknown, tags: [...tags] }
}

export function exportExchange(kind: Exchange['kind'], index: Index, workspaceName: string, target: Parent, theme: Theme) {
  // Cap recursion before creating an exchange document that v1 could not read.
  const assertDepth = (depth: number) => { if (depth > DEPTH_LIMIT) failure('', '嵌套过深，请分批导出或使用完整备份') }
  const node = (value: Node, depth: number): PackageNode => {
    assertDepth(depth)
    return { name: value.name, description: value.description, tags: value.tags, mastery: value.mastery,
      children: (index.children.get(value.id) ?? []).map(child => node(child, depth + 2)) }
  }
  const tree = (value: Item, depth: number): PackageTree => ({ root: node(index.nodes.get(value.rootId!)!, depth + 1) })
  const folder = (name: string, id: Parent, depth: number): PackageFolder => {
    assertDepth(depth)
    return { name, items: (index.directory.get(id) ?? []).map((item): PackageItem => item.kind === 'folder'
      ? { type: 'folder', value: folder(item.name, item.id, depth + 3) }
      : { type: 'tree', value: tree(item, depth + 3) }) }
  }
  const item = target ? index.items.get(target) : undefined
  const branch = target ? index.nodes.get(target) : undefined
  const payload = kind === 'theme' ? theme
    : kind === 'workspace' ? folder(workspaceName, null, 2)
    : kind === 'folder' && item?.kind === 'folder' ? folder(item.name, item.id, 2)
    : kind === 'tree' && item?.kind === 'tree' ? tree(item, 2)
    : kind === 'subtree' && branch ? node(branch, 2)
    : failure('payload', '请选择与导出类型对应的对象')
  const result = JSON.stringify({ format: 'KnowAtlas', formatVersion: 1, kind, exportedAt: new Date().toISOString(), payload }, null, 2)
  parseExchange(result)
  return result
}

export type ImportRoot = { name: string; conflict: boolean; type: 'node' | 'tree' | 'folder'; entry: PackageItem | PackageNode }
export type ImportChoice = { name: string; skip: boolean }

export function importTotals(roots: ImportRoot[], skipped: Set<number>) {
  const tags = new Set<string>()
  let retained = 0, excluded = 0
  for (const [i, root] of roots.entries()) {
    const pending = [root.entry]
    const include = !skipped.has(i)
    while (pending.length) {
      const entry = pending.pop()!
      if (include) retained++
      else excluded++
      if ('children' in entry) {
        if (include) for (const tag of entry.tags) tags.add(tag)
        for (const child of entry.children) pending.push(child)
      } else if (entry.type === 'tree') pending.push(entry.value.root)
      else for (const item of entry.value.items) pending.push(item)
    }
  }
  return { retained, excluded, tags: [...tags] }
}


export function prepareImport(exchange: Exclude<Exchange, { kind: 'theme' }>, index: Index, folder: Parent, node: Parent) {
  const target = exchange.kind === 'workspace' ? null : folder
  if (target && index.items.get(target)?.kind !== 'folder') throw new Error('请选择目标文件夹')
  const items = index.directory.get(target) ?? []
  if (exchange.kind === 'subtree') {
    if (!node || !index.nodes.has(node)) throw new Error('导入子树前，请先选中目标父节点')
    return { target: node, roots: [{ type: 'node', entry: exchange.payload, name: exchange.payload.name,
      conflict: (index.children.get(node) ?? []).some(child => child.name === exchange.payload.name) }] as ImportRoot[] }
  }
  const incoming: PackageItem[] = exchange.kind === 'workspace' ? exchange.payload.items
    : exchange.kind === 'tree' ? [{ type: 'tree', value: exchange.payload }]
    : [{ type: 'folder', value: exchange.payload as PackageFolder }]
  return { target, roots: incoming.map((entry): ImportRoot => {
    const name = entry.type === 'tree' ? entry.value.root.name : entry.value.name
    return { name, type: entry.type, entry, conflict: items.some(item => item.kind === entry.type && item.name === name) }
  }) }
}

export function importContent(data: Content, index: Index, target: Parent, roots: ImportRoot[], choices: ImportChoice[]) {
  const added: { type: ImportRoot['type']; id: Id }[] = []
  const applyNode = (from: PackageNode, to: Node) => {
    to.description = from.description
    to.tags = from.tags
    to.mastery = from.mastery
    for (const child of from.children) applyNode(child, addNode(data, index, to.id, child.name))
  }
  const applyItem = (entry: PackageItem, parent: Parent, name?: string): Item => {
    if (entry.type === 'tree') {
      const result = addItem(data, index, 'tree', parent, name ?? entry.value.root.name)
      applyNode(entry.value.root, index.nodes.get(result.rootId!)!)
      return result
    }
    const result = addItem(data, index, 'folder', parent, name ?? entry.value.name)
    for (const child of entry.value.items) applyItem(child, result.id)
    return result
  }
  roots.forEach(({ type, entry }, offset) => {
    const choice = choices[offset]
    if (choice.skip) return
    if (type === 'node') {
      if (!target) throw new Error('缺少目标父节点')
      const node = addNode(data, index, target, choice.name)
      applyNode(entry as PackageNode, node)
      added.push({ type, id: node.id })
    } else {
      const item = applyItem(entry as PackageItem, target, choice.name)
      added.push({ type, id: item.id })
    }
  })
  return added
}
