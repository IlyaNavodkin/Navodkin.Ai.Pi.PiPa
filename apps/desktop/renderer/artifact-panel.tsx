import { useEffect, useRef, useState } from 'react'
import { Button } from '@mantine/core'
import { Dialog } from './ui/dialog'
import { Icon } from './ui/lucide'
import type {
  ArtifactCaptureResult, ArtifactExportResult, ArtifactFile, ArtifactMetadata, ArtifactPage, ArtifactPreview, ArtifactReadResult, ArtifactScope,
} from '../../../packages/contracts/artifacts'
import { artifactMessages } from './artifact-messages'
import { useInterfaceLocale } from './locale-provider'
import './artifact-panel.css'

type CapturePreview = Extract<ArtifactPreview, { status: 'ready' }>
type CaptureState =
  | { kind: 'loading' }
  | { kind: 'ready'; value: CapturePreview; requestId: string; unconfirmed?: true }
  | { kind: 'issue'; status: Exclude<ArtifactPreview['status'] | ArtifactCaptureResult['status'], 'ready' | 'stored'> }
  | { kind: 'unavailable' }

function ArtifactFields({ segments, file }: { segments: string[]; file: ArtifactFile }) {
  const { locale } = useInterfaceLocale()
  const labels = artifactMessages[locale]
  const size = new Intl.NumberFormat(locale, { style: 'unit', unit: 'byte', unitDisplay: 'short' }).format(file.sizeBytes)
  return <dl className="artifact-fields">
    <dt>{labels.source}</dt><dd><bdi>{segments.join('/')}</bdi></dd>
    <dt>{labels.size}</dt><dd>{size}</dd>
    <dt>{labels.format}</dt><dd><bdi>{file.mime}</bdi></dd>
    <dt>SHA-256</dt><dd><code>{file.sha256}</code></dd>
  </dl>
}

export function ProjectArtifactCapture({ projectId, segments, scope, onSaved }: {
  projectId: string; segments: string[]; scope?: ArtifactScope; onSaved?(artifact: ArtifactMetadata): void
}) {
  const { locale } = useInterfaceLocale()
  const labels = artifactMessages[locale]
  const [dialog, setDialog] = useState<CaptureState>()
  const [saving, setSaving] = useState(false)
  const [saved, setSaved] = useState(false)
  const revision = useRef(0)
  const pendingWrite = useRef(false)
  useEffect(() => () => { revision.current++ }, [])

  async function prepare() {
    if (pendingWrite.current) return
    const request = ++revision.current
    setSaved(false)
    setDialog({ kind: 'loading' })
    try {
      const value = await window.piPa.request({ type: 'artifact.capture.preview', projectId, segments, scope })
      if (request !== revision.current) return
      if (!('kind' in value) || value.kind !== 'artifact_preview') {
        setDialog({ kind: 'unavailable' })
      } else if (value.status === 'ready') {
        setDialog({ kind: 'ready', value, requestId: crypto.randomUUID() })
      } else {
        setDialog({ kind: 'issue', status: value.status })
      }
    } catch {
      if (request === revision.current) setDialog({ kind: 'unavailable' })
    }
  }

  async function confirm(prepared: Extract<CaptureState, { kind: 'ready' }>) {
    if (pendingWrite.current) return
    const request = revision.current
    pendingWrite.current = true
    setSaving(true)
    try {
      const value = await window.piPa.request({
        type: 'artifact.capture', projectId, segments, scope, expectedSha256: prepared.value.file.sha256, requestId: prepared.requestId,
      })
      if (request !== revision.current) return
      if (!('kind' in value) || value.kind !== 'artifact_capture') {
        setDialog({ ...prepared, unconfirmed: true })
      } else if (value.status === 'stored') {
        setDialog(undefined)
        setSaved(true)
        onSaved?.(value.artifact)
      } else {
        setDialog({ kind: 'issue', status: value.status })
      }
    } catch {
      if (request === revision.current) setDialog({ ...prepared, unconfirmed: true })
    } finally {
      pendingWrite.current = false
      if (request === revision.current) setSaving(false)
    }
  }

  function close() {
    if (pendingWrite.current) return
    revision.current++
    setDialog(undefined)
  }

  return <div className="artifact-capture">
    <div className="artifact-actions">
      <Button type="button" className="button button-small" variant="default" onClick={() => { void prepare() }}>{labels.capture}</Button>
      {saved && <span className="artifact-notice" role="status">{labels.saved}</span>}
    </div>
    {dialog && <Dialog opened wide busy={saving} icon="folder" title={labels.captureTitle} onClose={close}
      lockScroll={false} closeOnClickOutside={false}>
      <div className="artifact-dialog">
        {dialog.kind !== 'ready' && <p><bdi>{segments.join('/')}</bdi></p>}
        {dialog.kind === 'loading' && <p className="artifact-notice" role="status">{labels.reading}</p>}
        {dialog.kind === 'unavailable' && <p role="alert">{labels.previewFailed}</p>}
        {dialog.kind === 'issue' && <p role="alert">{labels.captureIssues[dialog.status]}</p>}
        {dialog.kind === 'ready' && <>
          <ArtifactFields segments={segments} file={dialog.value.file} />
          {dialog.value.text !== undefined ? dialog.value.text ?
            <pre className="artifact-code" aria-label={labels.content} tabIndex={0}>{dialog.value.text}</pre> :
            <p className="artifact-notice">{labels.emptyFile}</p> :
            <p className="artifact-notice">{dialog.value.file.mime === 'text/plain' ? labels.readIssues.too_large : labels.captureIssues.binary}</p>}
          {dialog.unconfirmed && <p role="alert">{labels.captureUnconfirmed}</p>}
        </>}
        {saving && <p role="status">{labels.saving}</p>}
        <div className="artifact-actions artifact-dialog-actions">
          <Button type="button" className="button" variant="default" data-autofocus disabled={saving} onClick={close}>
            {dialog.kind === 'loading' || dialog.kind === 'ready' ? labels.cancel : labels.close}
          </Button>
          {dialog.kind === 'ready' && <Button type="button" className="button button-primary" disabled={saving}
            onClick={() => { void confirm(dialog) }}>{dialog.unconfirmed ? labels.retry : labels.confirm}</Button>}
          {(dialog.kind === 'unavailable' || dialog.kind === 'issue') && <Button type="button" className="button" variant="default"
            onClick={() => { void prepare() }}>{labels.refreshPreview}</Button>}
        </div>
      </div>
    </Dialog>}
  </div>
}

type PageState = { key: string; page?: ArtifactPage; failed?: true; loadingMore?: true }

export function ArtifactHistoryPane({ projectId, runId, refresh = 0, className, onCount }: {
  projectId: string; runId?: string; refresh?: number; className?: string; onCount?: (count: string | undefined) => void
}) {
  const { locale } = useInterfaceLocale()
  const labels = artifactMessages[locale]
  const [reload, setReload] = useState(0)
  const [state, setState] = useState<PageState>()
  const [selectedId, setSelectedId] = useState<string>()
  const key = JSON.stringify([projectId, runId, refresh, reload])
  const current = state?.key === key ? state : undefined
  const selected = current?.page?.artifacts.find(item => item.id === selectedId)
  const loadingMore = useRef<string>(undefined)

  useEffect(() => {
    let active = true
    void window.piPa.request({ type: 'artifact.list', projectId, runId }).then(value => {
      if (active) setState('kind' in value && value.kind === 'artifact_page' ? { key, page: value } : { key, failed: true })
    }, () => { if (active) setState({ key, failed: true }) })
    return () => { active = false }
  }, [key, projectId, runId])

  useEffect(() => {
    const page = current?.page
    onCount?.(page ? String(page.artifacts.length) + (page.nextBefore ? '+' : '') : undefined)
  }, [current?.page, onCount])

  async function more(before: string) {
    if (loadingMore.current === key) return
    loadingMore.current = key
    setState(value => value?.key === key ? { ...value, failed: undefined, loadingMore: true } : value)
    try {
      const value = await window.piPa.request({ type: 'artifact.list', projectId, runId, before })
      if (!('kind' in value) || value.kind !== 'artifact_page') throw new Error('Artifact page unavailable')
      setState(previous => previous?.key === key && previous.page?.nextBefore === before ? {
        key, page: { ...value, artifacts: [...previous.page.artifacts, ...value.artifacts] },
      } : previous)
    } catch {
      setState(value => value?.key === key ? { ...value, loadingMore: undefined, failed: true } : value)
    } finally { if (loadingMore.current === key) loadingMore.current = undefined }
  }

  return <section aria-label={labels.title} className={['artifact-history', className].filter(Boolean).join(' ')}>
    <header className="artifact-history-heading">
      <h2>{labels.title}</h2>
      <Button type="button" className="button button-small button-quiet" variant="default" aria-label={labels.refresh}
        title={labels.refresh} onClick={() => setReload(count => count + 1)}><Icon name="refresh" size={15} /></Button>
    </header>
    {!current && <p className="artifact-notice" role="status">{labels.requesting}</p>}
    {current?.failed && <p role="alert">{labels.listFailed}</p>}
    {current?.page && (
      current.page.artifacts.length ? <ul className="artifact-list" aria-label={labels.browse}>
        {current.page.artifacts.map(item => <li key={item.id}>
          <Button type="button" className="button button-small button-quiet artifact-row" variant="subtle"
            title={item.segments.join('/')} aria-current={selected?.id === item.id ? 'true' : undefined} onClick={() => setSelectedId(item.id)}>
            <bdi>{item.segments.join('/')}</bdi>
            <time dateTime={item.createdAt}>{new Date(item.createdAt).toLocaleString(locale, { dateStyle: 'short', timeStyle: 'medium' })}</time>
          </Button>
        </li>)}
      </ul> : <p className="artifact-notice">{labels.emptyList}</p>
    )}
    {current?.page?.nextBefore && <Button type="button" className="button button-small" variant="default" disabled={current.loadingMore}
      onClick={() => { void more(current.page!.nextBefore!) }}>{labels.loadMore}</Button>}
    {selected && <ArtifactDetails key={selected.id} artifact={selected} />}
  </section>
}

function ArtifactDetails({ artifact }: { artifact: ArtifactMetadata }) {
  const { locale } = useInterfaceLocale()
  const labels = artifactMessages[locale]
  const { projectId, id: artifactId } = artifact
  const [readRevision, setReadRevision] = useState(0)
  const [details, setDetails] = useState<ArtifactReadResult | 'failed'>()
  const [exportResult, setExportResult] = useState<ArtifactExportResult | 'pending' | 'unconfirmed'>()
  const exporting = useRef(false)

  useEffect(() => {
    let active = true
    void window.piPa.request({ type: 'artifact.read', projectId, artifactId }).then(value => {
      if (active) setDetails('kind' in value && value.kind === 'artifact_read' && value.artifact.id === artifactId &&
        value.artifact.projectId === projectId ? value : 'failed')
    }, () => { if (active) setDetails('failed') })
    return () => { active = false }
  }, [projectId, artifactId, readRevision])

  async function download() {
    if (exporting.current) return
    exporting.current = true
    setExportResult('pending')
    try { setExportResult(await window.piPa.exportArtifact({ projectId, artifactId, locale })) }
    catch { setExportResult('unconfirmed') }
    finally { exporting.current = false }
  }

  const readStatus = details && details !== 'failed' ? details.status : undefined
  const exportable = readStatus === 'text' || readStatus === 'binary' || readStatus === 'too_large'
  return <article className="artifact-details">
    <ArtifactFields segments={artifact.segments} file={artifact} />
    {details === undefined && <p className="artifact-notice" role="status">{labels.reading}</p>}
    {details === 'failed' && <p role="alert">{labels.readFailed}</p>}
    {details && details !== 'failed' && (details.status === 'text' ? details.text ?
      <pre className="artifact-code" aria-label={labels.content} tabIndex={0}>{details.text}</pre> :
      <p className="artifact-notice">{labels.emptyFile}</p> :
      <p className="artifact-notice" role={details.status === 'unavailable' || details.status === 'corrupt' ? 'alert' : 'status'}>
        {labels.readIssues[details.status]}
      </p>)}
    <div className="artifact-actions">
      {readStatus === 'busy' && <Button type="button" className="button button-small" variant="default" onClick={() => {
        setDetails(undefined)
        setReadRevision(value => value + 1)
      }}>{labels.retryRead}</Button>}
      <Button type="button" className="button button-small" variant="default" disabled={!exportable || exportResult === 'pending'}
        onClick={() => { void download() }}>{labels.export}</Button>
    </div>
    {exportResult === 'unconfirmed' && <p role="alert">{labels.exportUnconfirmed}</p>}
    {exportResult && typeof exportResult === 'object' && (exportResult.status === 'error' ?
      <p role="alert">{labels.exportIssues[exportResult.reason]}</p> :
      <p className="artifact-notice" role="status">{exportResult.status === 'exported' ? labels.exported : labels.exportCancelled}</p>)}
  </article>
}
