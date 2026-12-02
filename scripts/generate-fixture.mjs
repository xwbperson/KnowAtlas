import { writeFileSync } from 'node:fs'

const [mode, destination] = process.argv.slice(2)
const target = { daily: 3000, large: 10000 }[mode]
if (!target || !destination) {
  console.error('用法：node scripts/generate-fixture.mjs <daily|large> <新的输出文件.json>')
  process.exit(1)
}

const topics = ['数学与逻辑', '计算机科学', '语言与写作', '社会与历史', '自然科学', '工程方法']
let count = 0
const node = (name, children = []) => {
  const serial = ++count
  return {
    name,
    description: serial % 5 === 0
      ? '性能检索标记 · 用更长的中文说明验证浏览、搜索和渲染。'.repeat(8) + '\n$$f(x)=\\sum_{k=1}^{n} k^2$$'
      : '用中文记录要点。公式示例 $x^2+y^2=z^2$。',
    tags: [serial % 2 === 0 ? '基础' : '应用', '主题' + serial % 7],
    mastery: serial % 5 || null,
    children,
  }
}
const folder = name => ({ type: 'folder', value: { name, items: [] } })
const tree = root => ({ type: 'tree', value: { root } })
const categories = topics.map(folder)
const sections = categories.map(category => {
  const sections = ['基础', '专题', '应用'].map(folder)
  category.value.items.push(...sections)
  return sections
}).flat()

if (mode === 'large') {
  const root = node('性能样本 $f(x)$')
  for (let branch = 1; branch <= 20; branch++) {
    const child = node('分支 ' + branch)
    root.children.push(child)
    for (let topic = 1; topic <= 14; topic++) child.children.push(node('主题 ' + topic))
  }
  const focus = root.children[0].children[0]
  focus.name = '500 节点性能分支'
  for (let i = 1; i <= 500; i++) {
    focus.children.push(node(i % 6 === 0 ? '节点 ' + i + ' · $\\int_0^1 x^2 dx$' : '节点 ' + i))
  }
  let cursor = 0
  while (count < 2000) {
    const slot = cursor++ % 279 + 1
    const parent = root.children[Math.floor(slot / 14)].children[slot % 14]
    parent.children.push(node('条目 ' + cursor))
  }
  categories[0].value.items.unshift(tree(root))
}

const totalTrees = mode === 'large' ? 45 : 36
for (let i = 0; i < totalTrees; i++) {
  const goal = count + Math.ceil((target - count) / (totalTrees - i))
  const root = node('知识树 ' + String(i + 1).padStart(2, '0'))
  sections[i % sections.length].value.items.push(tree(root))
  let branch = 1
  while (count < goal) {
    const parent = node('子领域 ' + branch++)
    root.children.push(parent)
    for (let topic = 1; topic <= 8 && count < goal; topic++) {
      const child = node('知识点 ' + topic)
      parent.children.push(child)
      if (topic % 4 === 0 && count < goal) child.children.push(node('验证示例'))
    }
  }
}
const document = { format: 'KnowAtlas', formatVersion: 1, kind: 'workspace',
  payload: { name: 'KnowAtlas ' + (mode === 'daily' ? '日常验收样本' : '大型验收样本'), items: categories } }
writeFileSync(destination, JSON.stringify(document), { encoding: 'utf8', flag: 'wx' })
console.log('已生成 ' + count + ' 个物理节点（包含树根）')
