import { useEffect, useRef, useState } from 'react'
import { Button, Modal } from '@mantine/core'
import type { Project } from '../../../packages/contracts'
import { isProjectWorktreeBaseOid, isProjectWorktreeId, type ProjectWorktree,
  type ProjectWorktreePreview, type ProjectWorktreeRejection } from '../../../packages/contracts/project-worktree'
import { useInterfaceLocale } from './locale-provider'
import { projectWorktreeMessages } from './project-worktree-messages'
import './project-worktree.css'

type Dialog =
  | { kind: 'loading' }
  | { kind: 'unavailable'; detail?: string }
  | { kind: 'preview' | 'creating'; value: ProjectWorktreePreview }
  | { kind: 'rejected'; reason: ProjectWorktreeRejection; baseOid?: string }
  | { kind: 'outcome'; worktree: ProjectWorktree }
  | { kind: 'unknown'; baseOid: string }

type History = { kind: 'loading' | 'unavailable' } | { kind: 'ready'; worktrees: ProjectWorktree[] }
type UnknownWorktree = Extract<ProjectWorktree, { status: 'unknown' }>

interface Props {
  project: Project
  disabled: boolean
  onDescribeError(error: unknown): string
  onClose(): void
  onOpenProject(projectId: string): Promise<void>
}

export function ProjectWorktreeDialog({ project, disabled, onDescribeError, onClose, onOpenProject }: Props) {
  const { locale } = useInterfaceLocale()
  const text = projectWorktreeMessages[locale]
  const [dialog, setDialog] = useState<Dialog>({ kind: 'loading' })
  const [previewAttempt, setPreviewAttempt] = useState(0)
  const [history, setHistory] = useState<History>()
  const [opening, setOpening] = useState(false)
  const [openFailed, setOpenFailed] = useState(false)
  const [reviewing, setReviewing] = useState<string>()
  const [reviewFailed, setReviewFailed] = useState<string>()
  const active = useRef(false)
  const historyVersion = useRef(0)
  const hash = dialog.kind === 'preview' || dialog.kind === 'creating' ? dialog.value.baseOid :
    dialog.kind === 'outcome' ? dialog.worktree.baseOid : 'baseOid' in dialog ? dialog.baseOid : undefined
  const locked = dialog.kind === 'creating' || opening || reviewing !== undefined

  useEffect(() => {
    let current = true
    setDialog({ kind: 'loading' })
    void window.piPa.request({ type: 'project.worktree.preview', projectId: project.id }).then(value => {
      if (!current) return
      if ('kind' in value && value.kind === 'project_worktree_preview' && value.projectId === project.id &&
          isProjectWorktreeId(value.previewId) && isProjectWorktreeBaseOid(value.baseOid) && Number.isFinite(value.expiresAt)) {
        setDialog({ kind: 'preview', value })
      } else if ('kind' in value && value.kind === 'project_worktree_result' && value.status === 'rejected') {
        setDialog({ kind: 'rejected', reason: value.reason })
      } else setDialog({ kind: 'unavailable' })
    }).catch(error => {
      if (current) setDialog({ kind: 'unavailable', detail: onDescribeError(error) })
    })
    return () => { current = false }
  }, [project.id, previewAttempt, onDescribeError])

  async function open(id: string) {
    setOpening(true)
    setOpenFailed(false)
    try { await onOpenProject(id) }
    catch { setOpenFailed(true) }
    finally { setOpening(false) }
  }

  async function create(preview: ProjectWorktreePreview) {
    if (active.current || disabled) return
    if (preview.expiresAt <= Date.now()) {
      setDialog({ kind: 'rejected', reason: 'preview_expired', baseOid: preview.baseOid })
      return
    }
    active.current = true
    historyVersion.current++
    setDialog({ kind: 'creating', value: preview })
    setHistory(undefined)
    setReviewFailed(undefined)
    const unknown: Dialog = { kind: 'unknown', baseOid: preview.baseOid }
    try {
      const value = await window.piPa.request({
        type: 'project.worktree.create', projectId: project.id,
        previewId: preview.previewId, baseOid: preview.baseOid, requestId: crypto.randomUUID(),
      })
      if (!('kind' in value) || value.kind !== 'project_worktree_result') {
        setDialog(unknown)
      } else if (value.status === 'rejected') {
        setDialog({ kind: 'rejected', reason: value.reason, baseOid: preview.baseOid })
      } else if (value.worktree.sourceProjectId === project.id && value.worktree.baseOid === preview.baseOid &&
          value.worktree.status === value.status) {
        setDialog({ kind: 'outcome', worktree: value.worktree })
        if (value.worktree.status === 'ready') await open(value.worktree.projectId)
      } else setDialog(unknown)
    } catch { setDialog(unknown) }
    finally { active.current = false }
  }

  async function showHistory() {
    const version = ++historyVersion.current
    setHistory({ kind: 'loading' })
    try {
      const value = await window.piPa.request({ type: 'project.worktree.list', projectId: project.id })
      if (version !== historyVersion.current) return
      if ('kind' in value && value.kind === 'project_worktree_list' && value.projectId === project.id) {
        const worktrees = value.worktrees.filter(item => item.sourceProjectId === project.id)
          .toSorted((left, right) => right.createdAt.localeCompare(left.createdAt)).slice(0, 5)
        setHistory({ kind: 'ready', worktrees })
      } else setHistory({ kind: 'unavailable' })
    } catch {
      if (version === historyVersion.current) setHistory({ kind: 'unavailable' })
    }
  }

  async function review(worktree: UnknownWorktree) {
    if (active.current || disabled || worktree.reviewedAt || !isProjectWorktreeId(worktree.worktreeId)) return
    active.current = true
    setReviewing(worktree.worktreeId)
    setReviewFailed(undefined)
    try {
      const value = await window.piPa.request({ type: 'project.worktree.review',
        projectId: project.id, worktreeId: worktree.worktreeId })
      if (!('kind' in value) || value.kind !== 'project_worktree_result' || value.status !== 'unknown' ||
          value.worktree.status !== 'unknown' || value.worktree.worktreeId !== worktree.worktreeId ||
          value.worktree.sourceProjectId !== project.id || value.worktree.baseOid !== worktree.baseOid ||
          !value.worktree.reviewedAt || !Number.isFinite(Date.parse(value.worktree.reviewedAt))) {
        setReviewFailed(worktree.worktreeId)
        return
      }
      const reviewed = value.worktree
      historyVersion.current++
      setHistory(current => current?.kind === 'ready'
        ? { kind: 'ready', worktrees: current.worktrees.map(item => item.worktreeId === reviewed.worktreeId ? reviewed : item) }
        : undefined)
      setDialog(current => current.kind === 'outcome' && current.worktree.worktreeId === reviewed.worktreeId
        ? { kind: 'outcome', worktree: reviewed } : current)
    } catch { setReviewFailed(worktree.worktreeId) }
    finally {
      active.current = false
      setReviewing(undefined)
    }
  }

  function recovery(worktree: UnknownWorktree) {
    return <div className="project-worktree-recovery">
      <p>{text.recoveryFolder} <code>worktrees/{worktree.worktreeId}</code></p>
      {worktree.reviewedAt ? <p role="status">{text.reviewed}</p> : <>
        <p>{text.inspectFolder}</p>
        <Button type="button" className="button button-small" variant="default" disabled={locked || disabled}
          loading={reviewing === worktree.worktreeId} onClick={() => { void review(worktree) }}>{text.review}</Button>
        {reviewFailed === worktree.worktreeId && <p role="alert">{text.reviewUnavailable}</p>}
      </>}
    </div>
  }

  const result = dialog.kind === 'outcome' ? dialog.worktree : undefined
  const needsReview = dialog.kind === 'rejected' && (dialog.reason === 'source_busy' || dialog.reason === 'recovery_required')
  const reviewedResult = result?.status === 'unknown' && result.reviewedAt !== undefined
  const reviewedHistory = history?.kind === 'ready' && history.worktrees.some(item => item.status === 'unknown' && item.reviewedAt)
  const retryPreview = dialog.kind === 'unavailable' || (dialog.kind === 'rejected' && !needsReview) || result?.status === 'failed' ||
    reviewedResult || (needsReview && reviewedHistory)
  const failure = result?.status === 'failed' ? result.failure : undefined
  const failureText = failure === 'failed' ? text.failed : failure === 'cancelled' ? text.cancelled :
    failure && text.rejections[failure]

  return <Modal opened centered title={text.title} onClose={onClose} lockScroll={false}
    closeOnClickOutside={false} closeOnEscape={!locked} withCloseButton={!locked}
    closeButtonProps={{ 'aria-label': text.close }}
    classNames={{ content: 'project-worktree-modal', header: 'project-worktree-modal' }}>
    <div className="project-worktree-dialog">
      <dl>
        <dt>{text.source}</dt>
        <dd><bdi>{project.title}</bdi></dd>
        {hash && <><dt>{text.base}</dt><dd><code>{hash}</code></dd></>}
      </dl>
      {dialog.kind === 'loading' && <p role="status">{text.loading}</p>}
      {dialog.kind === 'preview' && <p>{text.description}</p>}
      {dialog.kind === 'creating' && <p role="status">{text.applying}</p>}
      {dialog.kind === 'unavailable' && <p role="alert">{locale === 'ru' ? dialog.detail ?? text.unavailable : text.unavailable}</p>}
      {dialog.kind === 'rejected' && <p role="alert">{text.rejections[dialog.reason]}</p>}
      {(dialog.kind === 'unknown' || result?.status === 'unknown') && <p role="alert">{text.unknown}</p>}
      {result?.status === 'unknown' &&
        !(history?.kind === 'ready' && history.worktrees.some(item => item.worktreeId === result.worktreeId)) && recovery(result)}
      {result?.status === 'creating' && <p role="status">{text.pending}</p>}
      {failureText && <p role="alert">{failureText}</p>}
      {result?.status === 'ready' && !openFailed && <p role="status">{text.resultReady}</p>}
      {openFailed && <p role="alert">{text.openingFailed}</p>}
      {history?.kind === 'loading' && <p role="status">{text.historyLoading}</p>}
      {history?.kind === 'unavailable' && <p role="alert">{text.historyUnavailable}</p>}
      {history?.kind === 'ready' && (history.worktrees.length ? (
        <ul className="project-worktree-history" aria-label={text.recent}>
          {history.worktrees.map(worktree => <li key={worktree.worktreeId}>
            <div><time dateTime={worktree.createdAt}>{new Date(worktree.createdAt).toLocaleString(locale)}</time> · {text.statuses[worktree.status]}</div>
            <code>{worktree.baseOid}</code>
            {worktree.status === 'unknown' && recovery(worktree)}
            {worktree.status === 'ready' && (
              <Button type="button" className="button button-small" variant="default" disabled={locked || disabled}
                onClick={() => { void open(worktree.projectId) }}>{text.open}</Button>
            )}
          </li>)}
        </ul>
      ) : <p>{text.historyEmpty}</p>)}
      <div className="project-worktree-actions">
        <Button type="button" className="button" variant="default" data-autofocus disabled={locked} onClick={onClose}>
          {dialog.kind === 'preview' || dialog.kind === 'loading' ? text.cancel : text.close}
        </Button>
        <Button type="button" className="button" variant="default" disabled={locked || disabled || history?.kind === 'loading'}
          onClick={() => { void showHistory() }}>{text.history}</Button>
        {retryPreview && <Button type="button" className="button" variant="default" disabled={locked || disabled}
          onClick={() => setPreviewAttempt(attempt => attempt + 1)}>{text.refresh}</Button>}
        {dialog.kind === 'preview' && <Button type="button" className="button button-primary" disabled={locked || disabled}
          onClick={() => { void create(dialog.value) }}>{text.confirm}</Button>}
        {result?.status === 'ready' && openFailed && (
          <Button type="button" className="button button-primary" disabled={locked || disabled}
            onClick={() => { void open(result.projectId) }}>{text.open}</Button>
        )}
      </div>
    </div>
  </Modal>
}
