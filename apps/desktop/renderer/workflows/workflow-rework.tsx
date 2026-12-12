import { useRef, useState, type FormEvent } from 'react'
import { Button, Modal, Textarea } from '@mantine/core'
import { MAX_WORKFLOW_REWORK_FEEDBACK_LENGTH, type WorkflowActivation } from '../../../../packages/contracts/workflow-run'
import { useInterfaceLocale } from '../locale-provider'
import { workflowRunMessages } from './workflow-run-messages'

export function WorkflowRework({ runId, step, turnId, version, onChanged }: {
  runId: string; step: WorkflowActivation; turnId: string; version: number; onChanged(): void
}) {
  const { locale } = useInterfaceLocale()
  const { rework: labels, close, cancel } = workflowRunMessages[locale]
  const [picked, setPicked] = useState<{ turnId: string; version: number }>()
  const [feedback, setFeedback] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const outgoing = useRef<{ feedback: string; requestId: string; expectedTurnId: string; expectedVersion: number } | undefined>(undefined)
  const pending = useRef(false)

  const current = step.canRework && picked?.version === version && picked.turnId === turnId
  function open() {
    setError(undefined)
    setPicked({ turnId, version })
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!current || !feedback.trim() || pending.current) return
    if (outgoing.current?.feedback !== feedback || outgoing.current.expectedTurnId !== turnId || outgoing.current.expectedVersion !== version) {
      outgoing.current = { feedback, requestId: crypto.randomUUID(), expectedTurnId: turnId, expectedVersion: version }
    }
    pending.current = true
    setBusy(true)
    setError(undefined)
    try {
      await window.piPa.request({ type: 'workflow.activation.rework', runId, activationId: step.id, ...outgoing.current })
      setPicked(undefined)
      setFeedback('')
      onChanged()
    } catch (failure) {
      const message = failure instanceof Error ? failure.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') : undefined
      setError(message || labels.error)
    } finally { pending.current = false; setBusy(false) }
  }

  return <>
    {step.canRework && <Button className="button button-small" variant="default" onClick={open}>{labels.open}</Button>}
    {picked && <Modal opened title={labels.open} onClose={() => setPicked(undefined)} centered
      withCloseButton={!busy} closeOnClickOutside={false} closeOnEscape={!busy} closeButtonProps={{ 'aria-label': close }}>
      <form className="workflow-run-form" onSubmit={event => { void submit(event) }}>
        <p>{labels.description(step.label)}</p>
        <p>{locale === 'ru'
          ? 'Проверьте уже выполненные изменения. Этот и последующие шаги могут повторно изменить файлы или выполнить команды.'
          : 'Check existing changes. This step and later steps may edit files or run commands again.'}</p>
        <Textarea spellCheck={true} label={labels.feedback} maxLength={MAX_WORKFLOW_REWORK_FEEDBACK_LENGTH} required value={feedback} data-autofocus rows={4}
          onChange={event => setFeedback(event.currentTarget.value)} disabled={busy || !current} />
        {!current && <p role="status">{labels.updated}</p>}
        {error && <p role="alert" className="error-text">{error}</p>}
        <div className="agent-chat-actions">
          <Button className="button" variant="default" type="button" disabled={busy} onClick={() => setPicked(undefined)}>{cancel}</Button>
          <Button className="button button-primary" type="submit" disabled={busy || !current || !feedback.trim()}>{labels.start}</Button>
        </div>
      </form>
    </Modal>}
  </>
}
