import { MarkdownMessage } from '../ui/markdown-message'
import { Disclosure } from '../ui/surfaces'
import { Dialog } from '../ui/dialog'
import { useRef, useState, type FormEvent } from 'react'
import { Button, Textarea } from '@mantine/core'
import {
  MAX_WORKFLOW_RESULT_LENGTH, type WorkflowActivation, type WorkflowResultResolutionScope, type WorkflowRun, type WorkflowRunRequest,
} from '../../../../packages/contracts/workflow-run'
import { useInterfaceLocale } from '../locale-provider'
import { workflowEditorMessages } from './workflow-editor-messages'
import { workflowDateLocale, workflowRunMessages } from './workflow-run-messages'

type Resolution = Extract<WorkflowRunRequest, { type: 'workflow.activation.correctResult' | 'workflow.activation.acceptPartial' }>
type ResultRecovery = NonNullable<WorkflowActivation['resultRecovery']>

function verifiedResolution(run: WorkflowRun, request: Resolution): boolean {
  if (run.id !== request.runId) return false
  if (request.type === 'workflow.activation.acceptPartial') {
    const receipt = run.partialAcceptance
    return run.status === 'accepted_partial' && receipt?.activationId === request.activationId &&
      receipt.turnId === request.expectedTurnId && receipt.evidenceHash === request.evidenceHash
  }
  const activation = run.activations.find(step => step.id === request.activationId)
  return activation?.turnId === request.expectedTurnId && activation.correctedResult === request.body
}

export function WorkflowResultRecovery({ step, recovery, runId, runVersion, onChanged }: {
  step: WorkflowActivation; recovery: ResultRecovery; runId: string; runVersion: number; onChanged(): void
}) {
  const { locale } = useInterfaceLocale()
  const { resultResolution: labels, cancel } = workflowRunMessages[locale]
  const editor = workflowEditorMessages[locale]
  const [reviewVersion, setReviewVersion] = useState<number>()
  const [body, setBody] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const outgoing = useRef<Resolution | undefined>(undefined)
  const pending = useRef(false)
  const correcting = recovery.kind === 'invalid_format'
  const title = correcting ? labels.correct : labels.accept
  const current = reviewVersion !== undefined && reviewVersion === runVersion
  const validBody = body.trim().length > 0 && body.length <= MAX_WORKFLOW_RESULT_LENGTH && !body.includes('\0')

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!current || (correcting && !validBody) || pending.current) return
    const previous = outgoing.current
    const sameRequest = previous?.expectedVersion === reviewVersion &&
      (correcting ? previous.type === 'workflow.activation.correctResult' && previous.body === body : previous.type === 'workflow.activation.acceptPartial')
    const scope: WorkflowResultResolutionScope = {
      runId, activationId: step.id, expectedTurnId: recovery.turnId, expectedVersion: reviewVersion,
      evidenceHash: recovery.evidenceHash, requestId: sameRequest ? previous.requestId : crypto.randomUUID(),
    }
    const request: Resolution = correcting ? { type: 'workflow.activation.correctResult', body, ...scope }
      : { type: 'workflow.activation.acceptPartial', ...scope }
    outgoing.current = request
    pending.current = true
    setBusy(true)
    setError(undefined)
    try {
      const result = await window.piPa.request(request)
      if (!('activations' in result) || !verifiedResolution(result, request)) throw new Error(labels.unknown)
      setReviewVersion(undefined)
      setBody('')
    } catch (failure) {
      const message = failure instanceof Error ? failure.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') : undefined
      setError(message || labels.unknown)
    } finally { pending.current = false; setBusy(false); onChanged() }
  }

  return <>
    <Button className="button button-small" variant="default" onClick={() => {
      setError(undefined)
      setReviewVersion(runVersion)
    }}>{title}</Button>
    {reviewVersion !== undefined && <Dialog opened icon="write" title={title} onClose={() => setReviewVersion(undefined)} wide
      closeOnClickOutside={false} busy={busy}>
      <form className="workflow-run-form" onSubmit={submit}>
        <p>{step.label}</p>
        <p>{correcting ? labels.correctHint : labels.acceptHint}</p>
        {correcting && step.resultFormat && <p className="wf-muted">{editor.inspector.format} · {editor.formats[step.resultFormat]}</p>}
        {correcting && <Textarea label={labels.body} value={body} rows={8} maxLength={MAX_WORKFLOW_RESULT_LENGTH}
          disabled={busy || !current} spellCheck={false} onChange={event => setBody(event.currentTarget.value)} />}
        {!current && <p role="status">{labels.stale}</p>}
        {busy && <p role="status">{labels.pending}</p>}
        {error && <p role="alert" className="error-text">{error}</p>}
        <div className="agent-chat-actions">
          <Button className="button" variant="default" type="button" data-autofocus disabled={busy}
            onClick={() => setReviewVersion(undefined)}>{cancel}</Button>
          <Button className="button button-primary" type="submit" disabled={busy || !current || (correcting && !validBody)}>
            {correcting ? labels.saveCorrection : labels.confirmPartial}
          </Button>
        </div>
      </form>
    </Dialog>}
  </>
}

export function WorkflowStepOutput({ text, correctedResult }: Pick<WorkflowActivation, 'text' | 'correctedResult'>) {
  const { locale } = useInterfaceLocale()
  const labels = workflowRunMessages[locale].resultResolution
  if (correctedResult === undefined) return text ? <div className="wf-answer">
    <MarkdownMessage text={text} limitedLabel={locale==='ru'?'Показан фрагмент ответа':'Showing part of the response'}/>
  </div> : null
  return <>
    {text !== undefined && <section aria-label={labels.original}><strong>{labels.original}</strong><pre>{text}</pre></section>}
    <section aria-label={labels.corrected}><strong>{labels.corrected}</strong><pre>{correctedResult}</pre></section>
  </>
}

export function WorkflowPartialAcceptance({ receipt, label }: {
  receipt: NonNullable<WorkflowRun['partialAcceptance']>; label?: string
}) {
  const { locale } = useInterfaceLocale()
  const labels = workflowRunMessages[locale].resultResolution
  const decidedAt = new Date(receipt.decidedAt).toLocaleString(workflowDateLocale[locale], { dateStyle: 'medium', timeStyle: 'short' })
  return <Disclosure label={<>{labels.receipt}</>}>
    <dl>
      <div><dt>{labels.step}</dt><dd>{label ?? receipt.activationId}</dd></div>
      <div><dt>{labels.turn}</dt><dd><code>{receipt.turnId}</code></dd></div>
      <div><dt>SHA-256</dt><dd><code>{receipt.evidenceHash}</code></dd></div>
      <div><dt>{labels.takenAt}</dt><dd><time dateTime={receipt.decidedAt}>{decidedAt}</time></dd></div>
    </dl>
  </Disclosure>
}
