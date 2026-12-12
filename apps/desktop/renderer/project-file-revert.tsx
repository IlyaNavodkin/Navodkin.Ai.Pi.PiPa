import { useRef, useState } from 'react'
import { Button, Modal } from '@mantine/core'
import type { ProjectRevertPreview, ProjectRevertResult } from '../../../packages/contracts/project-revert'
import { useInterfaceLocale } from './locale-provider'
import { englishRevertOutcomes, projectMessages } from './project-messages'

type Dialog = { kind: 'loading' } | { kind: 'preview'; value: ProjectRevertPreview } |
  { kind: 'result'; value: ProjectRevertResult } | { kind: 'unavailable' }

export function ProjectFileRevert({ projectId, segments, onApplied }: {
  projectId: string; segments: string[]; onApplied(): void
}) {
  const { locale } = useInterfaceLocale()
  const labels = projectMessages[locale].revert
  const [dialog, setDialog] = useState<Dialog | null>(null)
  const [applying, setApplying] = useState(false)
  const [lostReply, setLostReply] = useState(false)
  const requestId = useRef<string>(null)
  const pending = useRef(false)

  async function preview() {
    setDialog({ kind: 'loading' })
    setLostReply(false)
    requestId.current = null
    try {
      const value = await window.piPa.request({ type: 'project.revert.preview', projectId, segments })
      setDialog('kind' in value && value.kind === 'file_revert_preview' ? { kind: 'preview', value } : { kind: 'unavailable' })
    } catch {
      setDialog({ kind: 'unavailable' })
    }
  }

  async function apply(prepared: Extract<ProjectRevertPreview, { status: 'ready' }>) {
    if (pending.current) return
    pending.current = true
    requestId.current ??= crypto.randomUUID()
    setApplying(true)
    setLostReply(false)
    try {
      const value = await window.piPa.request({ type: 'project.revert.apply', projectId,
        previewId: prepared.previewId, requestId: requestId.current })
      if (!('kind' in value) || value.kind !== 'file_revert_result') {
        setLostReply(true)
        return
      }
      setDialog({ kind: 'result', value })
    } catch {
      setLostReply(true)
    } finally {
      pending.current = false
      setApplying(false)
    }
  }

  const ready = dialog?.kind === 'preview' && dialog.value.status === 'ready' ? dialog.value : undefined
  const outcome = dialog?.kind === 'result' ? dialog.value :
    dialog?.kind === 'preview' && dialog.value.status !== 'ready' ? dialog.value : undefined
  const locked = applying || dialog?.kind === 'loading'

  function close() {
    if (locked) return
    setDialog(null)
    if (dialog?.kind === 'result' && dialog.value.status === 'applied') onApplied()
  }

  return <>
    <Button type="button" className="button button-small" variant="default" onClick={() => { void preview() }}>
      {labels.action}
    </Button>
    {dialog && <Modal opened centered title={labels.title} onClose={close} size="xl" lockScroll={false}
      closeOnEscape={!locked} closeOnClickOutside={false} withCloseButton={!locked} closeButtonProps={{ 'aria-label': labels.closeDialog }}>
      <div className="project-revert-dialog">
        <p><bdi>{segments.join('/')}</bdi></p>
        {dialog.kind === 'loading' && <p role="status">{labels.reading}</p>}
        {dialog.kind === 'unavailable' && <p role="alert">{labels.unavailable}</p>}
        {ready && <>
          <p>{labels.preview}</p>
          <pre aria-label={labels.patch} tabIndex={0}>{ready.patch}</pre>
        </>}
        {applying && <p role="status">{labels.applying}</p>}
        {lostReply && <p role="alert">{labels.lost}</p>}
        {outcome && <p role={outcome.status === 'applied' || outcome.status === 'unchanged' ? 'status' : 'alert'}>
          {locale === 'ru' ? outcome.message : englishRevertOutcomes[outcome.status]}
          {outcome.recoveryPath && <> {labels.recoveryCopy} <code><bdi>{outcome.recoveryPath}</bdi></code>.</>}
        </p>}
        <div className="project-files-actions">
          <Button type="button" className="button" variant="default" data-autofocus disabled={locked} onClick={close}>
            {ready || dialog.kind === 'loading' ? labels.cancel : labels.close}
          </Button>
          {ready && <Button type="button" className="button button-primary" disabled={locked} onClick={() => { void apply(ready) }}>
            {lostReply ? labels.retry : labels.confirm}
          </Button>}
        </div>
      </div>
    </Modal>}
  </>
}
