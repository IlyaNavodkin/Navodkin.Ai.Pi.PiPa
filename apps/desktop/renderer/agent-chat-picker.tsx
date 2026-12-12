import { useState } from 'react'
import { Button, Modal, NativeSelect, SegmentedControl } from '@mantine/core'
import type { AgentRevision,ConversationMode } from '../../../packages/contracts'
import {isAskTool} from '../../../packages/contracts/chat-policy'
import { chatMessages } from './chat-messages'
import { useInterfaceLocale } from './locale-provider'

interface AgentChatPickerProps {
  initialRevisionId?:string
  projectTitle?:string
  revisions: readonly AgentRevision[]
  loading: boolean
  busy: boolean
  error?: string | null
  onClose(): void
  onOpenAgents(): void
  onCreate(revisionId: string,mode:ConversationMode): void
}

export function AgentChatPicker({ revisions, initialRevisionId,projectTitle, loading, busy, error, onClose, onOpenAgents, onCreate }: AgentChatPickerProps) {
  const { locale } = useInterfaceLocale()
  const labels = chatMessages[locale].picker
  const [picked, setPicked] = useState(initialRevisionId??'')
  const [mode,setMode]=useState<ConversationMode>('work')
  const selected = revisions.find(revision => revision.id === picked)
  const ru=locale==='ru'
  const tools=selected?.settings.piTools.filter(name=>mode==='work'||isAskTool(name))??[]
  const mcp=mode==='work'?selected?.settings.mcpTools.length??0:0
  return (
    <Modal
      opened title={labels.title} onClose={onClose} centered lockScroll={false}
      closeOnClickOutside={!busy} closeOnEscape={!busy} withCloseButton={!busy}
      closeButtonProps={{ 'aria-label': labels.close }}
      classNames={{ content: 'agent-chat-modal', header: 'agent-chat-modal-header' }}
    >
      <form className="agent-chat-picker" onSubmit={event => {
        event.preventDefault()
        if (selected && !busy && !loading && projectTitle) onCreate(selected.id,mode)
      }}>
        <p className="pp-agent-project">{ru?'Проект':'Project'} · <strong>{projectTitle}</strong></p>
        {loading && <p role="status">{labels.loading}</p>}
        {error && <p role="alert" className="error-text">{error}</p>}
        {!loading && revisions.length === 0 && <p>{labels.empty}</p>}
        {revisions.length > 0 && <>
          <NativeSelect
            label={labels.revision}
            value={selected?.id??''}
            disabled={busy}
            onChange={event => setPicked(event.currentTarget.value)}
            data={[{ value: '', label: labels.chooseRevision }, ...revisions.map(revision => ({
              value: revision.id, label: `${revision.name} · v${revision.number}`,
            }))]}
          />
          <SegmentedControl fullWidth disabled={busy} value={mode} onChange={value=>setMode(value==='ask'?'ask':'work')}
            data={[{value:'ask',label:'Ask'},{value:'work',label:'Work'}]}/>
          {selected&&<div className="pp-revision-preview" aria-live="polite">
            {selected.settings.description&&<p>{selected.settings.description}</p>}
            <p>{selected.settings.model==='default'?(ru?'Модель Pi по умолчанию':'Default Pi model'):selected.settings.model}
              {selected.settings.thinking!=='default'&&' · '+selected.settings.thinking}</p>
            <p><strong>{ru?'Инструменты':'Tools'} · {mode==='ask'?'Ask':'Work'}</strong></p>
            <div className="pp-agent-tools">
              {tools.map(name=><span key={name}>{name}</span>)}
              {!!mcp&&<span>MCP · {mcp}</span>}
              {!tools.length&&!mcp&&(ru?'Без инструментов':'No tools')}
            </div>
          </div>}
          <p className="pp-agent-help">{labels.description}</p>
        </>}
        <div className="agent-chat-actions">
          <Button className="button" variant="default" type="button" onClick={onOpenAgents} disabled={busy}>{labels.openCatalog}</Button>
          <Button className="button button-primary" type="submit" disabled={!selected || busy || loading || !projectTitle}>{labels.create}</Button>
        </div>
      </form>
    </Modal>
  )
}
