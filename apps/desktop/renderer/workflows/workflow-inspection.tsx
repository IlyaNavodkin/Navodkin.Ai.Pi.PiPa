import { useEffect, useState } from 'react'
import { Button, Modal } from '@mantine/core'
import type { WorkflowAttempt, WorkflowAttemptInput, WorkflowFileComparison } from '../../../../packages/contracts/workflow-run'
import type { ProjectFileResult } from '../../../../packages/contracts/files'
import { useInterfaceLocale } from '../locale-provider'
import { ProjectDiffPane } from '../project-diff'
import { projectMessages } from '../project-messages'
import { workflowMetrics } from './workflow-metrics'
import './workflow-inspection.css'

export function WorkflowMetrics({ attempts, observedAt, run = false }: { attempts: WorkflowAttempt[]; observedAt: number; run?: boolean }) {
  const { locale } = useInterfaceLocale()
  if (!attempts.length) return null
  const ru = locale === 'ru'
  const { tokens, total, measured, elapsed, timed, live, count } = workflowMetrics(attempts, observedAt)
  const format = (n: number) => n.toLocaleString(ru ? 'ru-RU' : 'en-US')
  const duration = elapsed === undefined ? '—' : elapsed < 1000 ? format(elapsed) + (ru ? ' мс' : ' ms')
    : elapsed < 60000 ? format(Math.floor(elapsed / 100) / 10) + (ru ? ' с' : ' s')
    : Math.floor(elapsed / 60000) + (ru ? ' мин ' : ' min ') + Math.floor(elapsed / 1000 % 60) + (ru ? ' с' : ' s')
  return <details className="wf-metrics">
    <summary>
      {run ? (ru ? 'Сумма по агентам' : 'Agent totals') : (ru ? 'Время Pi' : 'Pi time')} · {duration}
      {live && (ru ? ' сейчас' : ' live')} · {ru ? 'Токены' : 'Tokens'} · {total === undefined ? '—' : format(total)}
      {(timed < count || measured < count) && (ru ? ' · неполные данные' : ' · partial data')}
    </summary>
    {measured > 0 && <div className="wf-token-parts">
      <span>{ru ? 'Ввод' : 'Input'} <b>{format(tokens.input)}</b></span>
      <span>{ru ? 'Вывод' : 'Output'} <b>{format(tokens.output)}</b></span>
      <span>{ru ? 'Из кэша' : 'Cache read'} <b>{format(tokens.cacheRead)}</b></span>
      <span>{ru ? 'В кэш' : 'Cache write'} <b>{format(tokens.cacheWrite)}</b></span>
    </div>}
    <p>{ru ? `Замеры времени · ${timed} из ${count}. Данные Pi о токенах · ${measured} из ${count}.`
      : `Timed attempts · ${timed} of ${count}. Pi token reports · ${measured} of ${count}.`}</p>
    {run && <p>{ru ? 'Время суммируется по всем попыткам, включая параллельные ветки и доработки. Паузы между шагами исключены.'
      : 'Time adds up all attempts, including parallel work and rework. Pauses between steps are excluded.'}</p>}
  </details>
}

interface InspectProps {
  runId: string
  activationId: string
  projectId: string
  attempt: WorkflowAttempt
  label: string
  onOpenChat(conversationId: string, turnId: string): void
}

export function WorkflowInspection({ runId, activationId, projectId, attempt, label, onOpenChat }: InspectProps) {
  const { locale } = useInterfaceLocale()
  const ru = locale === 'ru'
  const [view, setView] = useState<'input' | 'files'>()
  const [generation, refresh] = useState(0)
  const [result, setResult] = useState<WorkflowAttemptInput | WorkflowFileComparison | 'error'>()
  const { turnId, status, fileReview, startedAtMs } = attempt
  const failed = status === 'failed' || status === 'interrupted' || status === 'cancelled'
  const inputTitle = ru ? 'Задание и источники' : 'Task and sources'
  const filesTitle = ru ? 'Сверить файлы' : 'Compare files'
  const close = () => { setView(undefined); setResult(undefined) }

  useEffect(() => {
    if (!view || (view === 'files' && fileReview !== 'available')) return
    let active = true
    const key = { runId, activationId, turnId }
    const command = view === 'files' ? { ...key, type: 'workflow.attempt.files' as const }
      : { ...key, type: 'workflow.attempt.input' as const }
    void window.piPa.request(command).then(data => {
      if (active) setResult('kind' in data && (data.kind === 'workflow_file_comparison' || data.kind === 'workflow_attempt_input') ? data : 'error')
    }, () => { if (active) setResult('error') })
    return () => { active = false }
  }, [runId, activationId, turnId, view, generation, fileReview, startedAtMs])

  return <>
    <Button className="button button-small" variant="default" onClick={() => setView('input')}>{inputTitle}</Button>
    {failed && <Button className="button button-small" variant="default" onClick={() => setView('files')}>{filesTitle}</Button>}
    {view && <Modal opened centered size="lg" onClose={close} title={view === 'files' ? filesTitle : inputTitle}
      closeButtonProps={{ 'aria-label': ru ? 'Закрыть' : 'Close' }}>
      <div className="wf-inspection">
        <header><strong>{label}</strong> · {ru ? 'Попытка' : 'Attempt'} {attempt.number} · #{turnId.slice(0,8)}</header>
        {view === 'files' && fileReview !== 'available'
          ? <p>{ru ? 'Нет снимка перед шагом. Можно проверить текущее состояние Git.' : 'No pre-step snapshot. You can inspect the current Git state.'}</p>
          : !result ? <p role="status">{ru ? 'Загрузка…' : 'Loading…'}</p>
          : result === 'error' ? <p role="alert">{ru ? 'Не удалось прочитать данные этой попытки.' : 'Could not load this attempt.'}</p>
          : result.kind === 'workflow_attempt_input'
            ? <AttemptInput input={result} open={(chat, turn) => { close(); onOpenChat(chat, turn) }} />
            : <FileChanges key={generation} comparison={result} projectId={projectId} />}
        {result && (view === 'files' || result === 'error') && <Button variant="default" className="button button-small"
          onClick={() => { setResult(undefined); refresh(n => n + 1) }}>{ru ? 'Обновить' : 'Refresh'}</Button>}
        {view === 'files' && <CurrentGit key={'git-' + generation} projectId={projectId} />}
      </div>
    </Modal>}
  </>
}

function AttemptInput({ input, open }: { input: WorkflowAttemptInput; open(chat: string, turn: string): void }) {
  const ru = useInterfaceLocale().locale === 'ru'
  const names = ru ? { previous: 'Предыдущий результат', draft: 'Черновик', review: 'Рецензия', rework: 'До доработки' }
    : { previous: 'Previous result', draft: 'Draft', review: 'Review', rework: 'Before rework' }
  return <>
    {!input.sources ? <p>{ru ? 'Связи с источниками не записаны.' : 'Source links were not recorded.'}</p>
      : !input.sources.length && <p>{ru ? 'Результаты других шагов не передавались.' : 'No results from earlier steps.'}</p>}
    {input.sources?.map(source => <section key={source.kind} className="wf-input-source">
      <strong>{names[source.kind]} · {source.label}</strong>
      <p>{ru ? 'Посещение' : 'Visit'} {source.visit} · {ru ? 'Попытка' : 'Attempt'} {source.attempt}
        {source.corrected && (ru ? ' · Исправлено вручную' : ' · Manually corrected')}</p>
      <pre tabIndex={0}>{source.text}</pre>
      <Button className="button button-small" variant="default" onClick={() => open(source.conversationId, source.turnId)}>
        {ru ? 'Открыть чат источника' : 'Open source chat'}
      </Button>
    </section>)}
    <strong>{input.dispatched ? (ru ? 'Задание при отправке в Pi' : 'Task at dispatch') : (ru ? 'Подготовленное задание' : 'Prepared task')}</strong>
    <pre tabIndex={0}>{input.message}</pre>
    <small>{ru ? 'Уточнения во время выполнения и статус доставки смотрите в чате шага.' : 'See the step chat for in-flight clarifications and delivery status.'}</small>
  </>
}

function FileChanges({ comparison, projectId }: { comparison: WorkflowFileComparison; projectId: string }) {
  const { locale } = useInterfaceLocale()
  const ru = locale === 'ru'
  const [path, select] = useState<string>()
  const labels = ru ? { added: 'Добавлен', modified: 'Изменён', deleted: 'Удалён', uncertain: 'Проверить' }
    : { added: 'Added', modified: 'Modified', deleted: 'Deleted', uncertain: 'Check' }
  const stamp = (value: string) => new Date(value).toLocaleString(ru ? 'ru-RU' : 'en-US')
  return <>
    <p>{stamp(comparison.capturedAt)} → {stamp(comparison.checkedAt)}</p>
    <p>{ru ? 'Сравнение с состоянием перед шагом. Файлы могли изменить и другие процессы.'
      : 'Compared with the state before this step. Other processes may have changed files too.'}</p>
    {comparison.partial && <p className="wf-partial">{ru ? 'Проверена часть проекта. Исключены .git и node_modules, действуют лимиты обхода и чтения.'
      : 'Partial scan. Excludes .git and node_modules. Scan and read limits apply.'}</p>}
    {!comparison.changes.length ? <p>{comparison.partial
      ? (ru ? 'Подтверждённых различий нет. Состояние непроверенных файлов неизвестно.' : 'No confirmed differences. Unchecked files remain unknown.')
      : (ru ? 'В проверенных файлах изменений не обнаружено.' : 'No changes detected in the files checked.')}</p>
      : <ul className="wf-change-list">{comparison.changes.map(change => <li key={change.path}>
        <span data-change={change.status}>{labels[change.status]}</span>
        {change.status === 'deleted' ? <code>{change.path}</code> : <button type="button" aria-pressed={path === change.path}
          onClick={() => select(change.path)}>{change.path}</button>}
      </li>)}</ul>}
    {path && <FilePreview key={path} path={path} projectId={projectId} />}
  </>
}

function FilePreview({ projectId, path }: { projectId: string; path: string }) {
  const { locale } = useInterfaceLocale()
  const [file, setFile] = useState<ProjectFileResult>()
  useEffect(() => {
    let active = true
    const fail = () => { if (active) setFile({ kind: 'file', status: 'unreadable' }) }
    void window.piPa.request({ type: 'project.files.read', projectId, segments: path.split('/') }).then(data => {
      if (active && 'kind' in data && data.kind === 'file') setFile(data)
      else fail()
    }, fail)
    return () => { active = false }
  }, [path, projectId])
  return <section><strong>{locale === 'ru' ? 'Сейчас на диске' : 'Now on disk'} · {path}</strong>
    {!file ? <p role="status">…</p> : file.status === 'ok' ? <pre tabIndex={0}>{file.text}</pre>
      : <p>{projectMessages[locale].files.issues[file.status]}</p>}
  </section>
}

function CurrentGit({ projectId }: { projectId: string }) {
  const [expanded, setExpanded] = useState(false)
  const ru = useInterfaceLocale().locale === 'ru'
  return <details onToggle={event => setExpanded(event.currentTarget.open)}>
    <summary>{ru ? 'Текущие изменения Git во всём проекте' : 'Current Git changes across the project'}</summary>
    {expanded && <ProjectDiffPane projectId={projectId} />}
  </details>
}
