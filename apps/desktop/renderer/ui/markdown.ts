import { messageWebLink } from '../../../../packages/contracts/message-links'

export type Inline = { kind: 'text' | 'code' | 'strong' | 'emphasis'; text: string } | { kind: 'link'; text: string; href: string }
export type MarkdownBlock = { kind: 'paragraph' | 'quote'; inline: Inline[] } |
  { kind: 'heading'; level: number; inline: Inline[] } |
  { kind: 'list'; ordered: boolean; items: Inline[][] } |
  { kind: 'table'; header: Inline[][]; rows: Inline[][][] } |
  { kind: 'code'; language?: string; text: string; closed: boolean } | { kind: 'cutoff' }

const MAX_PREVIEW = 120_000
const marker = /<\/?[a-z][^<>\r\n]{0,2048}>|`([^`\r\n]{1,2048})`|\*\*([^*\r\n]{1,2048})\*\*|\*([^*\r\n]{1,2048})\*|\[([^\[\]\r\n]{1,240})\]\(([^()\s\r\n]{1,2048})\)|https?:\/\/[^\s<>\[\]]{1,2040}/gi
const fence = /^ {0,3}(`{3,}|~{3,})(?:\s*([a-z0-9+_-]{1,24}))?\s*$/i
const heading = /^ {0,3}(#{1,6})[ \t]+(.+)$/
const list = /^ {0,3}(?:(\d{1,6})[.)]|[-*+])[ \t]+(.+)$/
const quote = /^ {0,3}> ?(.*)$/

export function markdownInline(text: string): Inline[] {
  const result: Inline[] = []
  let position = 0
  const add = (value: string) => { if (value) result.push({ kind: 'text', text: value }) }
  for (const match of text.matchAll(marker)) {
    const index = match.index ?? 0
    add(text.slice(position, index))
    const [raw, code, strong, emphasis, label, url] = match
    if (code !== undefined) result.push({ kind: 'code', text: code })
    else if (strong !== undefined) result.push({ kind: 'strong', text: strong })
    else if (emphasis !== undefined) result.push({ kind: 'emphasis', text: emphasis })
    else if (raw.startsWith('<')) add(raw)
    else {
      const address = url ?? raw.replace(/[.,!?;:)]+$/, '')
      const href = text[index - 1] === '!' ? undefined : messageWebLink(address)
      if (href && text[index - 1] !== '(' && text[index - 1] !== '<') {
        result.push({ kind: 'link', text: label ?? address, href })
        if (url === undefined) add(raw.slice(address.length))
      } else add(raw)
    }
    position = index + raw.length
  }
  add(text.slice(position))
  return result
}

function cells(line: string): string[] {
  const clean=line.trim().replace(/^\||\|$/g,'')
  return clean.split(/(?<!\\)\|/).map(cell=>cell.trim().replace(/\\\|/g,'|'))
}
function isTableHeader(line: string, separator: string | undefined) {
  if (!separator || !line.includes('|')) return false
  const titles=cells(line), rules=cells(separator)
  return titles.length>1 && titles.length<=16 && titles.length===rules.length && rules.every(rule=>/^:?-{3,}:?$/.test(rule))
}

/** A bounded deliberately inert Markdown subset. Never constructs HTML, images or an iframe from chat text. */
export function markdownBlocks(text: string): MarkdownBlock[] {
  const input = text.length > MAX_PREVIEW ? text.slice(0, MAX_PREVIEW) : text
  const lines = input.replace(/\r\n?/g, '\n').split('\n')
  const output: MarkdownBlock[] = []
  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    if (!line.trim()) { i++; continue }
    const opening = fence.exec(line)
    if (opening) {
      const body: string[] = []
      const delimiter = opening[1]
      let closed = false
      for (i++; i < lines.length; i++) {
        const check = lines[i].trim()
        if (check.length >= delimiter.length && [...check].every(ch => ch === delimiter[0])) { closed = true; i++; break }
        body.push(lines[i])
      }
      output.push({ kind: 'code', language: opening[2], closed, text: body.join('\n') })
      continue
    }
    const head = heading.exec(line)
    if (head) { output.push({ kind: 'heading', level: head[1].length, inline: markdownInline(head[2]) }); i++; continue }
    if (isTableHeader(line,lines[i+1])) {
      const header=cells(line).map(markdownInline)
      const rows: Inline[][][]=[]
      let parsed: string[]
      for (i+=2; i<lines.length && lines[i].includes('|') && (parsed=cells(lines[i])).length===header.length; i++) {
        rows.push(parsed.map(markdownInline))
      }
      output.push({kind:'table',header,rows})
      continue
    }
    const item = list.exec(line)
    if (item) {
      const ordered = item[1] !== undefined
      const items: Inline[][] = []
      while (i < lines.length) {
        const row = list.exec(lines[i]); if (!row || (row[1] !== undefined) !== ordered) break
        items.push(markdownInline(row[2])); i++
      }
      output.push({ kind: 'list', ordered, items }); continue
    }
    if (quote.test(line)) {
      const rows: string[] = []
      while (i < lines.length) { const row = quote.exec(lines[i]); if (!row) break; rows.push(row[1]); i++ }
      output.push({ kind: 'quote', inline: markdownInline(rows.join('\n')) }); continue
    }
    const paragraph = [line]
    for (i++; i < lines.length && lines[i].trim() && !fence.test(lines[i]) && !heading.test(lines[i]) && !list.test(lines[i]) && !quote.test(lines[i]) && !isTableHeader(lines[i],lines[i+1]); i++) {
      paragraph.push(lines[i])
    }
    output.push({ kind: 'paragraph', inline: markdownInline(paragraph.join('\n')) })
  }
  if (text.length > MAX_PREVIEW) output.push({ kind: 'cutoff' })
  return output
}
