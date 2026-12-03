export type Part = { kind: 'text' | 'inline' | 'block'; text: string; source?: string }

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
