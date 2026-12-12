import { useEffect, useState } from 'react'
import { Button } from '@mantine/core'
import type { ProjectDiffMode, ProjectDiffResult } from '../../../packages/contracts/project-diff'
import { useInterfaceLocale } from './locale-provider'
import { projectMessages } from './project-messages'
import './project-diff.css'

const modes: ProjectDiffMode[] = ['unstaged', 'staged']

function Patch({ text, label }: { text: string; label: string }) {
  const lines = text.split(/(?<=\n)/, 2048)
  let highlightedLength = 0
  return (
    <pre className="project-diff-patch" tabIndex={0} aria-label={label}>
      {lines.map((line, index) => {
        highlightedLength += line.length
        let tone: 'added' | 'removed' | 'range' | undefined
        if (line.startsWith('+') && !line.startsWith('+++')) tone = 'added'
        if (line.startsWith('-') && !line.startsWith('---')) tone = 'removed'
        if (line.startsWith('@@')) tone = 'range'
        return <span key={index} data-tone={tone}>{line}</span>
      })}
      {text.slice(highlightedLength)}
    </pre>
  )
}

export function ProjectDiffPane({ projectId }: { projectId: string }) {
  const { locale } = useInterfaceLocale()
  const labels = projectMessages[locale].diff
  const [mode, setMode] = useState<ProjectDiffMode>('unstaged')
  const [generation, refresh] = useState(0)
  const [state, setState] = useState<{ generation: number; mode: ProjectDiffMode; result: ProjectDiffResult }>()

  useEffect(() => {
    let active = true
    const unavailable: ProjectDiffResult = { kind: 'git_diff', status: 'error' }
    const settle = (result: ProjectDiffResult) => { if (active) setState({ generation, mode, result }) }
    void window.piPa.request({ type: 'project.diff.read', projectId, mode }).then(result => {
      settle('kind' in result && result.kind === 'git_diff' ? result : unavailable)
    }, () => settle(unavailable))
    return () => { active = false }
  }, [projectId, mode, generation])

  const result = state?.generation === generation && state.mode === mode ? state.result : undefined
  function select(next: ProjectDiffMode) {
    if (mode === next) return
    setMode(next)
    refresh(value => value + 1)
  }

  return (
    <section className="context-section project-diff" aria-label={labels.region}>
      <header className="project-diff-controls">
        <div role="group" aria-label={labels.changes}>
          {modes.map(item => (
            <Button key={item} aria-pressed={mode === item} onClick={() => select(item)}
              className="button button-small button-quiet" variant="default">{labels.modes[item]}</Button>
          ))}
        </div>
        <Button type="button" className="button button-small button-quiet" variant="default"
          aria-label={labels.refresh} title={labels.refresh} onClick={() => refresh(value => value + 1)}>↻</Button>
      </header>
      {!result ? <p role="status">{labels.reading}</p> : result.status !== 'ok' ? (
        <p role="status">{labels.issues[result.status]}</p>
      ) : (
        <>
          {result.truncated && <p role="status">{labels.truncated}</p>}
          {result.text ? <Patch text={result.text} label={labels.patch} /> : !result.truncated && (
            <p role="status">{labels.empty[mode]}</p>
          )}
        </>
      )}
    </section>
  )
}
