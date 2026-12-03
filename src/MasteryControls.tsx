import { useEffect, useRef, useState } from 'react'
import { Check, ChevronDown, ListFilter } from 'lucide-react'
import { masteryLevel, masteryLevels, type Mastery, type MasteryCounts } from './mastery'
import type { Theme } from './theme'

type Colors = Theme['mastery']['colors']

export function MasterySwatch({ color }: { color: string }) {
  return <span className="mastery-swatch" style={{ backgroundColor: color }} aria-hidden="true" />
}

export function MasteryPicker({ value, colors, change }: { value: Mastery; colors: Colors; change(value: Mastery): void }) {
  const level = masteryLevel(value)
  const details = useRef<HTMLDetailsElement>(null)
  return <details className="mastery-picker" ref={details}>
    <summary aria-label={'掌握程度 ' + level.label} title={level.help}>
      <MasterySwatch color={colors[level.key]} />
      <span>{level.mark} · {level.label}</span><ChevronDown size={15} />
    </summary>
    <div className="mastery-choices" role="group" aria-label="选择掌握程度">
      {masteryLevels.map(option => <button type="button" key={option.key} title={option.help}
        aria-pressed={option.value === value} onClick={() => {
          const panel = details.current
          if (panel) {
            panel.open = false
            panel.querySelector('summary')?.focus({ preventScroll: true })
          }
          change(option.value)
        }}>
        <MasterySwatch color={colors[option.key]} /><span>{option.mark} · {option.label}</span>
        {option.value === value && <Check size={14} aria-hidden="true" />}
      </button>)}
    </div>
  </details>
}

export function MasteryFilterControl({ values, matched, colors, change }: {
  values: readonly Mastery[]; matched?: number; colors: Colors; change(values: Mastery[]): void
}) {
  const [open, setOpen] = useState(false)
  const container = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const active = matched !== undefined
  useEffect(() => {
    if (!open) return
    const dismiss = (event: PointerEvent) => {
      if (event.target instanceof Node && !container.current?.contains(event.target)) setOpen(false)
    }
    window.addEventListener('pointerdown', dismiss)
    return () => window.removeEventListener('pointerdown', dismiss)
  }, [open])
  const status = active ? '全树匹配 ' + matched + ' 个知识节点' : '当前显示全部等级'
  return <div className="mastery-filter-control" ref={container} onKeyDown={event => {
    if (event.key !== 'Escape' || !open) return
    event.preventDefault()
    event.stopPropagation()
    setOpen(false)
    trigger.current?.focus({ preventScroll: true })
  }}>
    <button type="button" ref={trigger} className={'icon mastery-filter-trigger' + (active ? ' active' : '')}
      aria-expanded={open} aria-label="掌握程度筛选" aria-description={status}
      title={'掌握程度筛选 · ' + status} onClick={() => setOpen(value => !value)}>
      <ListFilter aria-hidden="true" />{active && <span aria-hidden="true">{matched}</span>}
    </button>
    {open && <div className="mastery-filter-panel" role="group" aria-label="筛选等级">
      <header className="label-row"><strong>掌握程度筛选</strong></header>
      {masteryLevels.map(level => <label key={level.key} className="mastery-filter-option">
        <input type="checkbox" checked={values.includes(level.value)} onChange={event =>
          change(event.target.checked ? [...values, level.value] : values.filter(value => value !== level.value))} />
        <MasterySwatch color={colors[level.key]} /><span>{level.mark} · {level.label}</span>
      </label>)}
      <div className="form-row">
        <button type="button" className="text-button" onClick={() => change(masteryLevels.map(level => level.value))}>全选</button>
        <button type="button" className="text-button" onClick={() => change([])}>清空</button>
      </div>
      <small aria-live="polite">{status}{active && '（含折叠节点）'}</small>
    </div>}
  </div>
}

export function MasteryDistribution({ counts, colors, find }: { counts: MasteryCounts; colors: Colors; find(value: Mastery): void }) {
  const total = counts.reduce((sum, count) => sum + count, 0)
  const proficient = counts[3] + counts[4]
  const percentage = (count: number) => total ? (count / total * 100).toFixed(1) + '%' : '—'
  return <div className="mastery-distribution">
    {total ? <div className="mastery-stack" aria-hidden="true">
      {masteryLevels.map((level, i) => counts[i] > 0 &&
        <span key={level.key} style={{ flexGrow: counts[i], backgroundColor: colors[level.key] }} />)}
    </div> : <p className="muted">暂无节点</p>}
    <div className="mastery-metrics">
      <span>已评估 <strong>{total - counts[0]} / {total}</strong></span>
      <span>L3 及以上 <strong>{proficient}（{percentage(proficient)}）</strong></span>
    </div>
    <table className="mastery-table">
      <thead><tr><th scope="col">等级</th><th scope="col">节点数</th><th scope="col">占全部节点</th></tr></thead>
      <tbody>{masteryLevels.map((level, i) => <tr key={level.key}>
        <th scope="row"><button type="button" className="text-button" onClick={() => find(level.value)}
          aria-label={'查找' + (level.value ? level.mark + ' ' : '') + level.label + '的节点'}>
          <MasterySwatch color={colors[level.key]} /> {level.mark} · {level.label}</button></th>
        <td>{counts[i]}</td><td>{percentage(counts[i])}</td>
      </tr>)}</tbody>
    </table>
  </div>
}
