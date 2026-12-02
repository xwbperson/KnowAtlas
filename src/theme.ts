export const light = {
  name: '浅色',
  canvas: { background: '#FFFFFF', pattern: 'dots', patternColor: '#E2E8F0', patternSpacing: 20 },
  fontFamily: 'Microsoft YaHei',
  rootNode: { fill: '#334155', textColor: '#FFFFFF', borderColor: '#334155', borderWidth: 1, radius: 8, fontSize: 16, fontWeight: 600 },
  node: { fill: '#F1F5F9', textColor: '#1E293B', borderColor: '#94A3B8', borderWidth: 1, radius: 6, fontSize: 14, fontWeight: 400 },
  edge: { color: '#94A3B8', width: 1.5, type: 'curve' },
  layout: { layerGap: 52, siblingGap: 16, paddingX: 12, paddingY: 8, maxNodeWidth: 260 },
}

export type Theme = typeof light

export function canvasFocusColor(background: string) {
  const linear = [1, 3, 5].map(start => {
    const channel = parseInt(background.slice(start, start + 2), 16) / 255
    return channel <= .04045 ? channel / 12.92 : ((channel + .055) / 1.055) ** 2.4
  })
  const luminance = .2126 * linear[0] + .7152 * linear[1] + .0722 * linear[2]
  return luminance > .235 ? '#104227' : '#caf8d9'
}

export const dark: Theme = {
  ...light, name: '深色',
  canvas: { ...light.canvas, background: '#18221F', patternColor: '#344842' },
  rootNode: { ...light.rootNode, fill: '#87B19A', borderColor: '#87B19A', textColor: '#14251E' },
  node: { ...light.node, fill: '#253731', borderColor: '#547568', textColor: '#EDF7F0' },
  edge: { ...light.edge, color: '#75988D' },
}

type Rule = { label: string } & (
  { type: 'name' | 'color' }
  | { type: 'number'; min: number; max: number; step?: number }
  | { type: 'select'; choices: Record<string, string>; numeric?: true }
)

const name = (label: string): Rule => ({ label, type: 'name' })
const color = (label: string): Rule => ({ label, type: 'color' })
const number = (label: string, min: number, max: number, step?: number): Rule => ({ label, type: 'number', min, max, step })
const select = (label: string, choices: Record<string, string>): Rule => ({ label, type: 'select', choices })
const nodeRules = {
  fill: color('填充'), textColor: color('文字颜色'), borderColor: color('边框颜色'), borderWidth: number('边框宽度', 0, 8),
  radius: number('圆角', 0, 32), fontSize: number('字号', 8, 48),
  fontWeight: { type: 'select', label: '字重', numeric: true, choices: Object.fromEntries(
    Array.from({ length: 9 }, (_, offset) => [String((offset + 1) * 100), String((offset + 1) * 100)]),
  ) } as Rule,
}

export const fields = { name: name('主题名称'), fontFamily: name('字体族') }
export const groups = {
  canvas: { label: '画布', fields: { background: color('背景'), pattern: select('网格', { none: '无', dots: '点阵', grid: '方格' }), patternColor: color('网格颜色'), patternSpacing: number('网格间距', 4, 100) } },
  rootNode: { label: '根节点', fields: nodeRules },
  node: { label: '普通节点', fields: nodeRules },
  edge: { label: '连接线', fields: { color: color('线条颜色'), width: number('线宽', 0.5, 8, 0.1), type: select('线型', { curve: '曲线', elbow: '折线', straight: '直线' }) } },
  layout: { label: '布局间距', fields: {
    layerGap: number('层级间距', 16, 240), siblingGap: number('同级间距', 4, 160),
    paddingX: number('水平内边距', 0, 48), paddingY: number('垂直内边距', 0, 48),
    maxNodeWidth: number('内容区最大宽度', 120, 1200),
  } },
}

export function fontStack(family: string) {
  return '"' + family.replace(/["\\\x00-\x1f]/g, letter => '\\' + letter.charCodeAt(0).toString(16) + ' ') + '", "Microsoft YaHei", sans-serif'
}
