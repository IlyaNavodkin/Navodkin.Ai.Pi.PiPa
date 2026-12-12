import { Button, Textarea } from '@mantine/core'
import { useRef, useState } from 'react'
import { useInterfaceLocale } from '../locale-provider'

interface Props {
  runId: string
  conversationId: string
  targetTurnId?: string
  recipient: string
  disabled: boolean
}

export function WorkflowSteer({ runId, conversationId, targetTurnId, recipient, disabled }: Props) {
  const ru = useInterfaceLocale().locale === 'ru'
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const outgoing = useRef<{ requestId: string; message: string } | undefined>(undefined)
  const pending = useRef(false)
  const message = text.trim()
  const canSend = !!targetTurnId && !disabled && !busy && message.length > 0 && !message.startsWith('/')

  async function send() {
    if (!targetTurnId || !canSend || pending.current) return
    if (outgoing.current?.message !== message) outgoing.current = { requestId: crypto.randomUUID(), message }
    pending.current = true
    setBusy(true)
    setError(undefined)
    try {
      await window.piPa.request({ type: 'workflow.step.steer', runId, conversationId, targetTurnId, ...outgoing.current })
      outgoing.current = undefined
      setText('')
    } catch (reason) {
      setError(reason instanceof Error ? reason.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '')
        : ru ? 'Не удалось передать уточнение.' : 'Could not deliver the clarification.')
    } finally { pending.current = false; setBusy(false) }
  }
  if (!targetTurnId && !text && !busy) return null
  return <form className="wf-steer" onSubmit={event => { event.preventDefault(); void send() }}>
    <Textarea autosize minRows={2} maxRows={5} maxLength={4096} value={text} disabled={busy}
      label={(ru ? 'Уточнение агенту' : 'Clarify for') + ' · ' + recipient}
      readOnly={!targetTurnId}
      description={!targetTurnId && !busy
        ? (ru ? 'Шаг завершён. Уточнение не отправлено. Текст можно скопировать.' : 'Step ended. Message not sent. You can copy the text.')
        : ru ? 'Pi передаст текст после текущих вызовов инструментов.' : 'Pi delivers the text after current tool calls.'}
      error={message.startsWith('/') ? (ru ? 'Введите текст без команды.' : 'Enter a message without a command.') : error}
      onChange={event => { setText(event.currentTarget.value); setError(undefined) }}
      onKeyDown={event => {
        if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.nativeEvent.isComposing) {
          event.preventDefault()
          void send()
        }
      }} />
    {!targetTurnId && !busy ? <Button variant="default" type="button" onClick={() => setText('')}>
      {ru ? 'Убрать текст' : 'Dismiss'}
    </Button> : <Button className="button button-primary" type="submit" disabled={!canSend} title="Ctrl+Enter">
      {ru ? 'Уточнить сейчас' : 'Clarify now'}
    </Button>}
  </form>
}
