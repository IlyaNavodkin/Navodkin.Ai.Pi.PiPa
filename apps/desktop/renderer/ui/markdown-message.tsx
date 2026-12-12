import { useMemo, type ReactNode } from 'react'
import {CodeBlock} from './code-block'
import { markdownBlocks, type Inline } from './markdown'

interface Props { text: string; onOpenLink?(href: string): void; limitedLabel: string }
function words(nodes: readonly Inline[], onOpenLink?: Props['onOpenLink']): ReactNode {
  return nodes.map((node, at) => {
    switch (node.kind) {
      case 'code': return <code key={at}>{node.text}</code>
      case 'strong': return <strong key={at}>{node.text}</strong>
      case 'emphasis': return <em key={at}>{node.text}</em>
      case 'link': return onOpenLink ? <a key={at} href={node.href} rel="noreferrer noopener" title={node.href} onClick={event => {
        event.preventDefault(); onOpenLink(node.href)
      }} onAuxClick={event => event.preventDefault()}>{node.text}</a> : <span key={at} title={node.href}>{node.text}</span>
      default: return node.text
    }
  })
}
export function MarkdownMessage({ text, onOpenLink, limitedLabel }: Props) {
  const blocks = useMemo(() => markdownBlocks(text), [text])
  const plain = blocks.length === 1 ? blocks[0] : undefined
  if (plain?.kind === 'paragraph' && plain.inline.every(node => node.kind === 'text')) {
    return <p className="message-body">{text}</p>
  }
  // Existing on-screen transcripts retain the same message-body container in formatted messages.
  return <div className="message-body pipa-markdown">{blocks.map((block, index) => {
    switch (block.kind) {
      case 'code': return <CodeBlock key={index} text={block.text} language={block.language} closed={block.closed}/>
      case 'list': {
        const List = block.ordered ? 'ol' : 'ul'
        return <List key={index}>{block.items.map((row, i) => <li key={i}>{words(row, onOpenLink)}</li>)}</List>
      }
      case 'table': return <div key={index} className="pipa-datatable"><table>
        <thead><tr>{block.header.map((cell,i)=><th key={i} scope="col">{words(cell,onOpenLink)}</th>)}</tr></thead>
        <tbody>{block.rows.map((row,i)=><tr key={i}>{row.map((cell,j)=><td key={j}>{words(cell,onOpenLink)}</td>)}</tr>)}</tbody>
      </table></div>
      case 'heading': return <div className="pipa-markdown-heading" role="heading" aria-level={Math.min(6, block.level + 2)} key={index}>{words(block.inline, onOpenLink)}</div>
      case 'quote': return <blockquote key={index}>{words(block.inline, onOpenLink)}</blockquote>
      case 'cutoff': return <p className="message-details" key={index}>{limitedLabel}</p>
      default: return <p key={index}>{words(block.inline, onOpenLink)}</p>
    }
  })}</div>
}
