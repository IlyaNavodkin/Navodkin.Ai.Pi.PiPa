import { useRef, useState } from 'react'
import { Button } from '@mantine/core'
import type { WorkflowRun } from '../../../../packages/contracts/workflow-run'
import type { WorkflowRunExportResult } from '../../preload/workflow-run-export'
import { useInterfaceLocale } from '../locale-provider'
import { workflowRunMessages } from './workflow-run-messages'

export function WorkflowRunExport({ run }: { run: Pick<WorkflowRun, 'id' | 'projectId'> }) {
  const { locale } = useInterfaceLocale()
  const labels = workflowRunMessages[locale].export
  const pending = useRef(false)
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<WorkflowRunExportResult>()

  async function save() {
    if (pending.current) return
    pending.current = true
    setBusy(true)
    setResult(undefined)
    try { setResult(await window.piPa.exportWorkflowRun({ runId: run.id, projectId: run.projectId, locale })) }
    catch { setResult({ status: 'error', reason: 'unavailable' }) }
    finally { pending.current = false; setBusy(false) }
  }

  return (
    <div className="workflow-run-export">
      <Button type="button" className="button" variant="default" disabled={busy} onClick={() => { void save() }}>
        {labels.button}
      </Button>
      {busy && <p role="status">{labels.saving}</p>}
      {result?.status === 'exported' && <p role="status">{labels.saved} <bdi>{result.name}</bdi>.</p>}
      {result?.status === 'cancelled' && <p role="status">{labels.cancelled}</p>}
      {result?.status === 'error' && <p role="alert" className="error-text">{labels.errors[result.reason]}</p>}
    </div>
  )
}
