import { Button, Checkbox, Modal, TextInput } from '@mantine/core'
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import {
  MAX_AGENT_SKILLS, type SkillCandidate, type SkillRequest, type SkillSnapshot, type SkillValue,
} from '../../../../packages/contracts/skills'
import { useInterfaceLocale } from '../locale-provider'
import { skillMessages } from './skill-messages'

type Catalog = Extract<SkillValue, { kind: 'skill_catalog' }>
type Preview = Extract<SkillValue, { kind: 'skill_preview' }>
type ListRequest = Extract<SkillRequest, { type: 'skill.list' }>
type Loading = 'loading' | 'ready' | 'unavailable'
type PreviewState = { candidate: SkillCandidate; status: Loading; value?: Preview }

async function requestSkill<Kind extends SkillValue['kind']>(command: SkillRequest, kind: Kind) {
  const result = await window.piPa.request(command)
  if (!('kind' in result) || result.kind !== kind) throw new Error('Unexpected skill response')
  return result as Extract<SkillValue, { kind: Kind }>
}

function useSkillList(command: ListRequest) {
  const [state, setState] = useState<{ status: Loading; value?: Catalog }>({ status: 'loading' })
  const generation = useRef(0)
  const refresh = useCallback(async () => {
    const request = ++generation.current
    setState(current => ({ ...current, status: 'loading' }))
    try {
      const value = await requestSkill(command, 'skill_catalog')
      if (request === generation.current) setState({ status: 'ready', value })
    } catch {
      if (request === generation.current) setState(current => ({ ...current, status: 'unavailable' }))
    }
  }, [command])

  useEffect(() => {
    void refresh()
    return () => { ++generation.current }
  }, [refresh])
  return { ...state, refresh }
}

function SkillSourceLabel({ candidate }: { candidate: SkillCandidate }) {
  const { locale } = useInterfaceLocale()
  const labels = skillMessages[locale]
  return <span className="agent-skill-source">
    {labels.source[candidate.source]}
    {candidate.manualOnly && <> · {labels.manual} <code>/skill:{candidate.name}</code></>}
  </span>
}

export function AgentSkillCatalog({ projectId, selected, disabled, onChange }: {
  projectId?: string; selected: readonly string[]; disabled: boolean; onChange(ids: readonly string[]): void
}) {
  const { locale } = useInterfaceLocale()
  const labels = skillMessages[locale]
  const titleId = useId()
  const command = useMemo<ListRequest>(() => ({ type: 'skill.list', projectId }), [projectId])
  const catalog = useSkillList(command)
  const [search, setSearch] = useState('')
  const [preview, setPreview] = useState<PreviewState>()
  const previewGeneration = useRef(0)
  useEffect(() => () => { ++previewGeneration.current }, [])
  const candidates = catalog.value?.candidates ?? []
  const query = search.trim().toLocaleLowerCase(locale)
  const visible = candidates.filter(candidate => !query ||
    `${candidate.name} ${candidate.description}`.toLocaleLowerCase(locale).includes(query))
  const staleIds = catalog.value || catalog.status === 'unavailable'
    ? selected.filter(id => !candidates.some(candidate => candidate.id === id))
    : []
  const [page,setPage]=useState(0)
  const totalPages=Math.max(1,Math.ceil(visible.length/10))
  const currentPage=Math.min(page,totalPages-1)
  const shown=visible.slice(currentPage*10,currentPage*10+10)
  const [revealIssue,setRevealIssue]=useState(false)
  const selectedNames = new Set(candidates.filter(candidate => selected.includes(candidate.id)).map(candidate => candidate.name))
  const ready = catalog.status === 'ready'

  async function showPreview(candidate: SkillCandidate) {
    setRevealIssue(false)
    const generation = ++previewGeneration.current
    setPreview({ candidate, status: 'loading' })
    try {
      const value = await requestSkill({ type: 'skill.preview', candidateId: candidate.id, projectId }, 'skill_preview')
      if (value.candidate.id !== candidate.id) throw new Error('Unexpected skill preview')
      if (generation === previewGeneration.current) setPreview({ candidate, status: 'ready', value })
    } catch {
      if (generation === previewGeneration.current) setPreview({ candidate, status: 'unavailable' })
    }
  }

  function closePreview() {
    ++previewGeneration.current
    setPreview(undefined)
  }

  return <section className="agent-editor-section agent-skills" aria-labelledby={titleId}>
    <div className="agent-editor-section-heading">
      <h3 id={titleId}>{labels.title}</h3>
      <Button className="button button-small" variant="default" disabled={disabled || catalog.status === 'loading'}
        onClick={() => { void catalog.refresh() }}>{labels.refresh}</Button>
    </div>
    <p className="agent-context-note">{labels.explanation}</p>
    <TextInput classNames={{ label: 'agent-input-label', input: 'agent-input' }} label={labels.search}
      value={search} onChange={event=>{setSearch(event.currentTarget.value);setPage(0)}} />
    <p className="agent-context-note">{labels.selected(selected.length, MAX_AGENT_SKILLS)}</p>
    {catalog.status === 'loading' && <p className="agent-context-note" role="status">{labels.loading}</p>}
    {catalog.status === 'unavailable' && <p className="agent-error-text" role="alert">{labels.unavailable}</p>}
    {ready && !visible.length && <p className="agent-context-note">{query ? labels.noMatches : labels.empty}</p>}
    {ready && !!staleIds.length && <p className="agent-context-note">{labels.stale}</p>}
    {(visible.length > 0 || staleIds.length > 0) && <ul className="agent-skill-entries">
      {staleIds.map(id => <li key={id} data-skill-candidate-id={id} data-skill-unavailable="">
        <Checkbox label={labels.unknownCandidate(id)} checked disabled={disabled}
          onChange={() => onChange(selected.filter(value => value !== id))} />
      </li>)}
      {shown.map(candidate => {
        const checked = selected.includes(candidate.id)
        const duplicate = !checked && selectedNames.has(candidate.name)
        const canAdd = ready && !duplicate && selected.length < MAX_AGENT_SKILLS
        return <li key={candidate.id} data-skill-candidate-id={candidate.id} data-skill-source={candidate.source}>
          <Checkbox classNames={{ label: 'agent-tool-label', description: 'agent-tool-description' }} label={candidate.name}
            description={<>
              <SkillSourceLabel candidate={candidate} />
              <span className="agent-skill-description" dir="auto">{candidate.description}</span>
              {duplicate && <span className="agent-skill-description">{labels.duplicate}</span>}
            </>}
            checked={checked} disabled={disabled || (!checked && !canAdd)}
            onChange={event => {
              if (!event.currentTarget.checked) onChange(selected.filter(id => id !== candidate.id))
              else if (canAdd) onChange([...selected, candidate.id])
            }} />
          <Button className="button button-small" variant="default" aria-label={labels.previewSkill(candidate.name)}
            disabled={disabled || !ready} onClick={() => { void showPreview(candidate) }}>{labels.preview}</Button>
        </li>
      })}
    </ul>}
    {totalPages>1&&<nav className="skill-pages" aria-label={locale==='ru'?'Страницы скиллов':'Skill pages'}>
      <button type="button" className="button" disabled={currentPage===0} onClick={()=>setPage(currentPage-1)}>{locale==='ru'?'Назад':'Previous'}</button>
      <span aria-live="polite">{currentPage+1} / {totalPages}</span>
      <button type="button" className="button" disabled={currentPage+1===totalPages} onClick={()=>setPage(currentPage+1)}>{locale==='ru'?'Далее':'Next'}</button>
    </nav>}
    {!!catalog.value?.diagnostics.length && <details className="agent-skill-diagnostics">
      <summary>{labels.diagnostics}</summary>
      <ul className="agent-skill-entries">
        {catalog.value.diagnostics.map(({ source, path, message }, index) => <li key={`${source}:${path}:${index}`}>
          <span>{labels.source[source]}</span> <code dir="auto">{path}</code><p dir="auto">{message}</p>
        </li>)}
      </ul>
    </details>}
    {preview && <Modal opened title={labels.previewSkill(preview.candidate.name)} onClose={closePreview}
      centered closeButtonProps={{ 'aria-label': labels.close }}>
      <SkillSourceLabel candidate={preview.candidate} />
      {preview.status === 'loading' && <p role="status">{labels.previewLoading}</p>}
      {preview.status === 'unavailable' && <p className="agent-error-text" role="alert">{labels.previewError}</p>}
      {preview.value && <>
        <button type="button" className="button" disabled={revealIssue} onClick={()=>{
          void window.piPa.revealSkill({candidateId:preview.candidate.id,...(projectId?{projectId}:{})})
            .then(ok=>{if(!ok)setRevealIssue(true)},()=>setRevealIssue(true))
        }}>{locale==='ru'?'Открыть в проводнике':'Open containing folder'}</button>
        {revealIssue&&<p role="alert" className="agent-error-text">{locale==='ru'?'Папка недоступна или скилл изменился. Обновите каталог.':'The folder is unavailable or the skill changed. Refresh the catalog.'}</p>}
        <pre className="agent-skill-preview" dir="auto" tabIndex={0}>{preview.value.text}</pre>
        {preview.value.files.length > 0 && <details className="agent-skill-diagnostics">
          <summary>{labels.files}</summary>
          <ul>{preview.value.files.map(file => <li key={file}><code dir="auto">{file}</code></li>)}</ul>
        </details>}
      </>}
    </Modal>}
  </section>
}

export function SkillRevisionList({ projectId, snapshotIds, revokedIds, onRevoked }: {
  projectId?: string; snapshotIds: readonly string[]; revokedIds: ReadonlySet<string>; onRevoked(id: string): void
}) {
  const { locale } = useInterfaceLocale()
  const labels = skillMessages[locale]
  const command = useMemo<ListRequest>(() => ({ type: 'skill.list', projectId, snapshotIds }), [projectId, snapshotIds])
  const catalog = useSkillList(command)
  const [revokeSnapshot, setRevokeSnapshot] = useState<SkillSnapshot>()
  const [busy, setBusy] = useState(false)
  const [revokeFailed, setRevokeFailed] = useState(false)
  const inFlight = useRef(false)

  async function revoke() {
    if (!revokeSnapshot || inFlight.current || revokedIds.has(revokeSnapshot.id)) return
    inFlight.current = true
    setBusy(true)
    setRevokeFailed(false)
    try {
      const result = await requestSkill({ type: 'skill.disable', snapshotId: revokeSnapshot.id }, 'skill_snapshot')
      if (result.snapshot.id !== revokeSnapshot.id || result.snapshot.status !== 'disabled') throw new Error('Unexpected skill revocation')
      onRevoked(result.snapshot.id)
      setRevokeSnapshot(undefined)
    } catch {
      setRevokeFailed(true)
      void catalog.refresh()
    } finally {
      inFlight.current = false
      setBusy(false)
    }
  }

  return <>
    {catalog.status === 'loading' && <p className="agent-context-note" role="status">{labels.loading}</p>}
    {catalog.status === 'unavailable' && <div>
      <p className="agent-error-text" role="alert">{labels.snapshotError}</p>
      <Button className="button button-small" variant="default" onClick={() => { void catalog.refresh() }}>{labels.refresh}</Button>
    </div>}
    <ul className="agent-skill-entries" aria-label={labels.pinned}>
      {snapshotIds.map(id => {
        const snapshot = catalog.value?.snapshots.find(item => item.id === id)
        const disabled = revokedIds.has(id) || snapshot?.status === 'disabled'
        const status = disabled ? 'disabled' : snapshot?.status
        return <li key={id} data-skill-snapshot-id={id}>
          <div>
            <strong>{snapshot?.name ?? labels.unknownSnapshot(id)}</strong>
            {snapshot && <SkillSourceLabel candidate={snapshot} />}
            {status && <span className="agent-context-note">{labels.status[status]}</span>}
            {!snapshot && catalog.status === 'ready' && !disabled && <span className="agent-context-note">{labels.status.unavailable}</span>}
          </div>
          {snapshot && !disabled && <Button className="button button-small" variant="default"
            aria-label={labels.revokeSkill(snapshot.name)} disabled={catalog.status !== 'ready'}
            onClick={() => { setRevokeFailed(false); setRevokeSnapshot(snapshot) }}>{labels.revoke}</Button>}
        </li>
      })}
    </ul>
    {revokeSnapshot && <Modal opened title={labels.revokeSkill(revokeSnapshot.name)} centered closeOnClickOutside={!busy}
      closeOnEscape={!busy} withCloseButton={!busy} closeButtonProps={{ 'aria-label': labels.close }}
      onClose={() => { if (!busy) setRevokeSnapshot(undefined) }}>
      <p>{labels.revokeHint}</p>
      {revokeFailed && <p className="agent-error-text" role="alert">{labels.revokeError}</p>}
      <div className="agent-mcp-actions">
        <Button className="button button-small" variant="default" data-autofocus disabled={busy}
          onClick={() => setRevokeSnapshot(undefined)}>{labels.cancel}</Button>
        <Button className="button button-small" color="red" loading={busy} disabled={revokeFailed}
          onClick={() => { void revoke() }}>{labels.confirmRevoke}</Button>
      </div>
    </Modal>}
  </>
}
