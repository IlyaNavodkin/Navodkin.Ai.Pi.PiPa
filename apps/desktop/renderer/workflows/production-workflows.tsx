import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react'
import type { DesktopRequest, Project } from '../../../../packages/contracts'
import type { WorkflowDefinition, WorkflowRevision } from '../../../../packages/contracts/workflow'
import { useInterfaceLocale } from '../locale-provider'
import { workflowEditorMessages } from './workflow-editor-messages'
import type { AgentRevision } from './workflow-model'
import {mergeCatalog} from './workflow-plan'
import { WorkflowLibrary, type WorkflowWorkspace } from './workflows-screen'

const StartWorkflow = lazy(() => import('./workflow-run-screens.js').then(module => ({ default: module.StartWorkflow })))

async function request<T extends WorkflowDefinition | WorkflowRevision | { workflows: WorkflowDefinition[] }>(
  command: DesktopRequest, fallback: string,
): Promise<T> {
  try { return await window.piPa.request(command) as T }
  catch (error) {
    throw new Error(error instanceof Error
      ? error.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '')
      : fallback)
  }
}

export function ProductionWorkflows({ revisions, inspectorHost, workspace, project, projects, onStarted }: {
  project?: Project
  projects: readonly Project[]
  onStarted(projectId: string, runId: string): void
  workspace: [WorkflowWorkspace, React.Dispatch<React.SetStateAction<WorkflowWorkspace>>]
  revisions: readonly AgentRevision[]; inspectorHost?: HTMLElement | null
}) {
  const { locale } = useInterfaceLocale()
  const labels = workflowEditorMessages[locale].library
  const [workflows, setWorkflows] = useState<WorkflowDefinition[]>([])
  const [loading, setLoading] = useState(true)
  const [launch, setLaunch] = useState<{ project: Project; revisionId: string; unpublished: boolean }>()
  const [error, setError] = useState<string>()
  const generation = useRef(0)
  const refresh = useCallback(async () => {
    const attempt = ++generation.current
    setLoading(true)
    setError(undefined)
    try {
      const { workflows } = await request<{ workflows: WorkflowDefinition[] }>({ type: 'workflow.list' }, labels.requestError)
      if (attempt === generation.current) setWorkflows(existing=>mergeCatalog(workflows,existing))
    } catch (failure) {
      if (attempt === generation.current) setError(failure instanceof Error ? failure.message : labels.readError)
    } finally {
      if (attempt === generation.current) setLoading(false)
    }
  }, [labels])

  useEffect(() => {
    void refresh()
    return () => { generation.current++ }
  }, [refresh])

  function apply(saved: WorkflowDefinition) {
    setWorkflows(current => current.some(entry => entry.id === saved.id)
      ? current.map(entry => entry.id === saved.id && entry.draftVersion <= saved.draftVersion && entry.revisions.length <= saved.revisions.length ? saved : entry)
      : [...current, saved])
    return saved
  }

  return <><WorkflowLibrary
    onLaunch={project ? (revisionId, unpublished) => setLaunch({ project, revisionId, unpublished }) : undefined}
    workspace={workspace}
    workflows={workflows}
    revisions={revisions}
    inspectorHost={inspectorHost}
    loading={loading}
    error={error}
    onRefresh={() => { void refresh() }}
    onCreate={async ({ id, draft }) => apply(await request<WorkflowDefinition>({ type: 'workflow.save', id, expectedVersion: 0, graph: draft }, labels.requestError))}
    onSave={async (workflow, graph, _publish, baseVersion) => graph === workflow.draft ? workflow
      : apply(await request<WorkflowDefinition>({ type: 'workflow.save', id: workflow.id, expectedVersion: baseVersion ?? workflow.draftVersion, graph }, labels.requestError))}
    onPublish={async saved => apply(await request<WorkflowDefinition>({
      type: 'workflow.publish', id: saved.id, expectedVersion: saved.draftVersion,
    }, labels.requestError))}
    onOpenRevision={revisionId => request<WorkflowRevision>({ type: 'workflow.revision.get', revisionId }, labels.requestError)}
  />
  {launch && <Suspense fallback={<p role="status">{labels.loading}</p>}>
    <StartWorkflow project={launch.project} projects={projects} revisions={revisions}
      pinnedRevisionId={launch.revisionId} unpublished={launch.unpublished}
      onClose={() => setLaunch(undefined)} onStarted={run => onStarted(run.projectId, run.id)} />
  </Suspense>}</>
}
