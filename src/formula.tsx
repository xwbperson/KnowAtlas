import { Fragment, memo, useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react'
import katex from 'katex'
import 'katex/dist/katex.min.css'

type Part = { kind: 'text' | 'inline' | 'block'; text: string; source?: string }

export function splitFormula(text: string, blocks: boolean): Part[] {
  const parts: Part[] = []
  let plain = ''
  let i = 0
  while (i < text.length) {
    if (text[i] === '\\' && text[i + 1] === '$') {
      plain += '$'
      i += 2
      continue
    }
    if (text[i] !== '$') {
      plain += text[i++]
      continue
    }
    const width = text[i + 1] === '$' ? 2 : 1
    let close = -1
    let blocked = false
    for (let next = i + width; next < text.length; next++) {
      const char = text[next]
      if (width === 1 && /[\r\n\u0085\u2028\u2029]/u.test(char)) break
      if (char === '\\') {
        next++
        continue
      }
      if (char !== '$') continue
      if (width === 1 && text[next + 1] === '$') {
        blocked = true
        break
      }
      if (width === 1 || text[next + 1] === '$') {
        close = next
        break
      }
    }
    if (close < 0 || blocked) {
      plain += text.slice(i, i + width)
      i += width
      continue
    }
    const formula = text.slice(i + width, close)
    const source = text.slice(i, close + width)
    if ((width === 2 && !blocks) || !formula.trim()) plain += source
    else {
      if (plain) parts.push({ kind: 'text', text: plain })
      plain = ''
      parts.push({ kind: width === 2 ? 'block' : 'inline', text: formula, source })
    }
    i = close + width
  }
  if (plain) parts.push({ kind: 'text', text: plain })
  return parts
}

const rendererCache = new Map<string, HTMLTemplateElement | null>()
function render(text: string, displayMode: boolean) {
  const key = (displayMode ? 'b:' : 'i:') + text
  if (rendererCache.has(key)) return rendererCache.get(key)
  let markup: string | null = null
  let requiresTrust = false
  try {
    if (text.length <= 8000) markup = katex.renderToString(text, { displayMode, throwOnError: true,
      trust: () => { requiresTrust = true; return false },
      strict: 'error', maxSize: 25, maxExpand: 150, output: 'htmlAndMathml' })
  } catch { /* Keep the original source readable when KaTeX rejects it. */ }
  let template: HTMLTemplateElement | null = null
  if (markup && !requiresTrust) {
    template = document.createElement('template')
    template.innerHTML = markup
  }
  if (!markup || markup.length <= 32768) {
    if (rendererCache.size >= 128) rendererCache.delete(rendererCache.keys().next().value!)
    rendererCache.set(key, template)
  }
  return template
}

function FormulaPart({ part, maxWidth }: { part: Part; maxWidth?: number }) {
  const template = useMemo(() => render(part.text, part.kind === 'block'), [part.text, part.kind])
  const inner = useRef<HTMLSpanElement>(null)
  const attach = useCallback((element: HTMLSpanElement | null) => {
    inner.current = element
    if (element && template) element.replaceChildren(template.content.cloneNode(true))
  }, [template])
  const [size, setSize] = useState<{ width: number; height: number }>()
  useLayoutEffect(() => {
    const element = inner.current
    if (!element || !maxWidth) return
    const measure = () => {
      const width = element.offsetWidth, height = element.offsetHeight
      setSize(old => width <= maxWidth ? undefined
        : old?.width === width && old.height === height ? old : { width, height })
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [template, maxWidth])
  if (!template) return <span title="该公式无法渲染">{part.source}</span>
  if (!maxWidth) return <span ref={attach} className={part.kind === 'block' ? 'formula-block' : 'formula-inline'} />
  const scale = size ? Math.min(1, maxWidth / Math.max(1, size.width)) : 1
  return <span className="formula-fit" title={part.source}
    style={size && scale < 1 && scale >= 0.65 ? { width: size.width * scale, height: size.height * scale } : undefined}>
    <span ref={attach} style={scale < 0.65 ? { position: 'absolute', visibility: 'hidden' } : scale < 1
      ? { position: 'absolute', transformOrigin: 'top left', transform: 'scale(' + scale + ')' } : undefined} />
    {scale < 0.65 && <span className="formula-omitted" aria-label="宽公式，完整内容见属性面板">公式…</span>}
  </span>
}

export const MathText = memo(function MathText({ text, blocks = false, maxWidth }: { text: string; blocks?: boolean; maxWidth?: number }) {
  return <>{splitFormula(text, blocks).map((part, index) => part.kind === 'text'
    ? <Fragment key={index}>{part.text}</Fragment>
    : <FormulaPart key={index} part={part} maxWidth={maxWidth} />)}</>
})
