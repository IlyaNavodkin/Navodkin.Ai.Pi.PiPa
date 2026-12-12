import { useEffect, useState } from 'react'
import { Button } from '@mantine/core'
import type { Project } from '../../../../packages/contracts'
import type { RecoveryInbox as RecoveryPage } from '../../../../packages/contracts/recovery-inbox'
import { useInterfaceLocale } from '../locale-provider'
import { workflowRunMessages } from './workflow-run-messages'

const mcpLabels = {
  ru: { unknown: 'Исход вызова MCP неизвестен', open: 'Открыть чат', review: 'Сверить вызов MCP',
    detail: 'Проверьте исход на сервере MCP. Подтверждение разрешает новые вызовы этого инструмента в чате.',
    confirm: 'Подтвердить сверку', cancel: 'Отмена', failed: 'Не удалось сохранить сверку MCP.' },
  en: { unknown: 'MCP call outcome unknown', open: 'Open chat', review: 'Review MCP call',
    detail: 'Check the outcome on the MCP server. Confirming allows new calls to this tool in this chat.',
    confirm: 'Confirm review', cancel: 'Cancel', failed: 'Could not save the MCP review.' },
}

export function RecoveryInbox({ projects, onOpenProject, onOpenRun, onOpenChat }: {
  projects: readonly Project[]; onOpenProject(projectId: string): void;
  onOpenRun(projectId: string, runId: string): void; onOpenChat(projectId: string, conversationId: string): void
}) {
  const { locale } = useInterfaceLocale()
  const labels = workflowRunMessages[locale].recovery
  const mcp = mcpLabels[locale]
  const [refresh, reload] = useState(0)
  const [state, setState] = useState<{ refresh: number; page?: RecoveryPage }>()
  const [review, setReview] = useState<{ id: string; requestId: string; pending?: true; failed?: true }>()
  const current = state?.refresh === refresh ? state : undefined

  useEffect(() => {
    let active = true
    async function read() {
      try {
        const page = await window.piPa.request({ type: 'recovery.list' })
        if (active) setState('kind' in page && page.kind === 'recovery_inbox' ? { refresh, page } : { refresh })
      } catch { if (active) setState({ refresh }) }
    }
    void read()
    return () => { active = false }
  }, [refresh])

  async function confirmMcpReview(conversationId: string) {
    if (!review || review.pending) return
    setReview({ ...review, pending: true })
    try {
      const result = await window.piPa.request({ type: 'mcp.recovery.review', conversationId, invocationId: review.id, requestId: review.requestId })
      if (!('kind' in result) || result.kind !== 'mcp_recovery_reviewed' || result.invocationId !== review.id) throw new Error()
      setReview(undefined)
      reload(value => value + 1)
    } catch { setReview({ id: review.id, requestId: review.requestId, failed: true }) }
  }

  return <section className="workflow-recovery" aria-label={labels.title}>
    <header className="workflow-run-actions">
      <h2>{labels.title}</h2>
      <Button className="button button-small" variant="default" aria-label={labels.refreshList}
        disabled={!current} onClick={() => reload(value => value + 1)}>{labels.refresh}</Button>
    </header>
    {!current && <p role="status">{labels.checking}</p>}
    {current && !current.page && <p role="alert" className="error-text">{labels.error}</p>}
    {current?.page?.items.length === 0 && <p>{labels.empty}</p>}
    {current?.page?.truncated && <p>{labels.truncated}</p>}
    {current?.page && current.page.items.length > 0 && <ul className="workflow-comments" aria-label={labels.entries}>
      {current.page.items.map(item => {
        const project = projects.find(project => project.id === item.projectId)
        if (item.kind === 'project_revert') return <li key={`revert:${item.previewId}`}>
          <strong>{labels.revert}</strong> · {project?.title}
          <p>{labels.workingFile} <code><bdi>{item.path}</bdi></code></p>
          {item.targetMissing && <p>{labels.missing}</p>}
          {item.recoveryPath && <p>{labels.copy} <code><bdi>{item.recoveryPath}</bdi></code></p>}
          {project && <Button className="button button-small" variant="default" onClick={() => onOpenProject(item.projectId)}>{labels.openProject}</Button>}
        </li>
        if (item.kind === 'workflow_run') return <li key={`run:${item.runId}`}>
          <strong>{labels.unknownRun}</strong> · {project?.title}
          <p><Button className="button button-small" variant="default" onClick={() => onOpenRun(item.projectId, item.runId)}>{labels.openRun}</Button></p>
        </li>
        if (item.kind === 'workflow_check') return <li key={`check:${item.activationId}`}>
          <strong>{labels.unknownCheck}</strong> · {project?.title}
          <p><Button className="button button-small" variant="default" onClick={() => onOpenRun(item.projectId, item.runId)}>{labels.openRun}</Button></p>
        </li>
        if (item.kind === 'mcp_invocation') return <li key={`mcp:${item.invocationId}`}>
          <strong>{mcp.unknown}</strong> · {project?.title}
          <p><code><bdi>{item.toolName}</bdi></code></p>
          <div className="workflow-run-actions">
            <Button className="button button-small" variant="default" onClick={() => onOpenChat(item.projectId, item.conversationId)}>{mcp.open}</Button>
            {review?.id !== item.invocationId && <Button className="button button-small" variant="default" disabled={review?.pending}
              onClick={() => setReview({ id: item.invocationId, requestId: crypto.randomUUID() })}>{mcp.review}</Button>}
          </div>
          {review?.id === item.invocationId && <>
            <p>{mcp.detail}</p>
            {review.failed && <p role="alert" className="error-text">{mcp.failed}</p>}
            <div className="workflow-run-actions">
              <Button className="button button-small" variant="default" disabled={review.pending}
                onClick={() => void confirmMcpReview(item.conversationId)}>{mcp.confirm}</Button>
              <Button className="button button-small" variant="default" disabled={review.pending} onClick={() => setReview(undefined)}>{mcp.cancel}</Button>
            </div>
          </>}
        </li>
        return <li key={`chat:${item.conversationId}`}>
          <strong>{labels.unknownStop}</strong> · {project?.title}
          <p><Button className="button button-small" variant="default" onClick={() => onOpenChat(item.projectId, item.conversationId)}>{labels.openChat}</Button></p>
        </li>
      })}
    </ul>}
  </section>
}
