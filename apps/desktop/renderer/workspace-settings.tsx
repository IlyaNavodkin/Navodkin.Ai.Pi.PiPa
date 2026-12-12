import {NoticeSettings} from './notifications'
import { useEffect, useRef, useState } from 'react'
import { Button, NativeSelect } from '@mantine/core'
import type { WorkspaceDiagnostics } from '../../../packages/contracts/diagnostics'
import type { ProfileBackupActionResult } from '../preload/profile-backup'
import { isInterfaceLocale } from './locale'
import { useInterfaceLocale } from './locale-provider'

export function WorkspaceSettings({ connected,onMemory,components }: { connected: boolean;onMemory?:()=>void;components?:import('react').ReactNode }) {
  const { locale, setLocale, storageFailed, text: { settings: labels } } = useInterfaceLocale()
  const diagnostics = labels.diagnosticsLabels
  const [values, setValues] = useState<WorkspaceDiagnostics>()
  const [error, setError] = useState<{ message?: string }>()
  const [refresh, reload] = useState(0)
  useEffect(() => {
    if (!connected) return
    let active = true
    let pending = false
    async function read() {
      if (pending) return
      pending = true
      try {
        const diagnostics = await window.piPa.request({ type: 'workspace.diagnostics' }) as WorkspaceDiagnostics
        if (active) { setValues(diagnostics); setError(undefined) }
      } catch (failure) {
        if (active) setError({ message: failure instanceof Error
          ? failure.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') : undefined })
      } finally { pending = false }
    }
    void read()
    const timer = setInterval(() => { void read() }, 2000)
    return () => { active = false; clearInterval(timer) }
  }, [connected, refresh])

  return <main className="simple-screen workspace-settings">
    <header><h1>{labels.title}</h1></header>
    {components}
    <article>
      <h2>{labels.profile}</h2>
      <p>{labels.preferences}</p>
      <NativeSelect label={labels.language} value={locale} w={240} maw="100%" onChange={event => {
        const next = event.currentTarget.value
        if (isInterfaceLocale(next)) setLocale(next)
      }}>
        <option value="ru" lang="ru">Русский</option>
        <option value="en" lang="en">English</option>
      </NativeSelect>
      {storageFailed && <p role="alert" className="error-text">{labels.saveLanguageFailed}</p>}
    </article>
    {onMemory&&<article>
      <h2>{locale==='ru'?'Память чатов':'Chat storage'}</h2>
      <p>{locale==='ru'?'Размер истории и вложений, свободное место и очистка по чатам.':'Review history, attachments and free space by chat.'}</p>
      <Button variant="default" disabled={!connected} onClick={onMemory}>{locale==='ru'?'Управление памятью':'Manage storage'}</Button>
    </article>}
    <NoticeSettings/>
    <ProfileBackupActions connected={connected} />
    <section aria-label={labels.workspaceDiagnostics} className="workspace-diagnostics">
      <header className="workspace-diagnostics-heading">
        <h2>{labels.diagnostics}</h2>
        <Button className="button button-small" variant="default" disabled={!connected} onClick={() => reload(value => value + 1)}>{labels.refresh}</Button>
      </header>
      {!connected && <p role="status">{labels.coreUnavailable}</p>}
      {connected && error && <p role="alert" className="error-text">{error.message || labels.readFailed}</p>}
      {connected && !values && !error && <p role="status">{labels.reading}</p>}
      {connected && values && <div className="workspace-diagnostics-grid">
        <DiagnosticGroup name={diagnostics.profile} entries={[
          [diagnostics.schema, values.schemaVersion], [diagnostics.projects, values.projectCount], [diagnostics.chats, values.conversationCount],
        ]} />
        <DiagnosticGroup name={diagnostics.piSessions} entries={[
          [diagnostics.activeSessions, values.pi.active], [diagnostics.idleSessions, values.pi.idle], [diagnostics.closingSessions, values.pi.retiring],
        ]} />
        <DiagnosticGroup name={diagnostics.turns} entries={[
          [diagnostics.ordinaryQueue, values.turnCounts.queuedOrdinary], [diagnostics.supplementalQueue, values.turnCounts.queuedSupplemental],
          [diagnostics.runningTurns, values.turnCounts.running], [diagnostics.unknownTurns, values.turnCounts.interrupted],
        ]} />
        <DiagnosticGroup name={diagnostics.runs} entries={[
          [diagnostics.runningRuns, values.workflowCounts.running], [diagnostics.pausedRuns, values.workflowCounts.paused],
          [diagnostics.waitingApproval, values.workflowCounts.waitingApproval],
        ]} />
      </div>}
    </section>
  </main>
}

export function ProfileBackupActions({ connected,backupOnly=false }: { connected: boolean;backupOnly?:boolean }) {
  const { locale, text: { settings: { backup: labels } } } = useInterfaceLocale()
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<ProfileBackupActionResult | { status: 'unknown' | 'restoredUnavailable' | 'openFailed' }>()
  const active = useRef(false)

  async function perform(action: 'backup' | 'restore') {
    if (active.current || !connected) return
    active.current = true
    setBusy(true)
    setResult(undefined)
    try { setResult(await (action === 'backup' ? window.piPa.backupProfile(locale) : window.piPa.restoreProfile(locale))) }
    catch { setResult({ status: 'unknown' }) }
    finally { active.current = false; setBusy(false) }
  }

  async function openRestored() {
    if (active.current || result?.status !== 'restored') return
    active.current = true
    setBusy(true)
    try {
      if (!await window.piPa.openRestoredProfile()) setResult({ status: 'restoredUnavailable' })
    } catch { setResult({ status: 'openFailed' }) }
    finally { active.current = false; setBusy(false) }
  }

  const error = result?.status === 'error' ? result.message :
    result?.status === 'unknown' || result?.status === 'restoredUnavailable' || result?.status === 'openFailed' ? labels[result.status] : undefined

  return <section className="workspace-diagnostics" aria-label={labels.region}>
    <header className="workspace-diagnostics-heading"><h2>{labels.heading}</h2></header>
    <p>{labels.description}</p>
    <div className="workspace-diagnostics-heading">
      <Button className="button" variant="default" disabled={!connected || busy} onClick={() => { void perform('backup') }}>{labels.create}</Button>
      {!backupOnly&&<Button className="button" variant="default" disabled={!connected || busy} onClick={() => { void perform('restore') }}>{labels.restore}</Button>}
    </div>
    {busy && <p role="status">{labels.performing}</p>}
    {error && <p role="alert" className="error-text">{error}</p>}
    {result?.status === 'cancelled' && <p role="status">{labels.cancelled}</p>}
    {(result?.status === 'created' || result?.status === 'restored') && <div className="workspace-profile-result" role="status">
      <p>{result.status === 'created' ? labels.created : labels.restored}</p>
      <code>{result.path}</code>
      {result.status === 'restored' && <Button className="button button-small" variant="default" disabled={busy}
        onClick={() => { void openRestored() }}>{labels.openRestored}</Button>}
    </div>}
  </section>
}

function DiagnosticGroup({ name, entries }: { name: string; entries: [string, number][] }) {
  return <section className="workspace-diagnostic-group" aria-label={name}>
    <h3>{name}</h3>
    <dl>{entries.map(([label, count]) => <div key={label}><dt>{label}</dt><dd>{count}</dd></div>)}</dl>
  </section>
}
