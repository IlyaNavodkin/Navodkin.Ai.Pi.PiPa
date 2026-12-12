import type { BrowserWindow } from 'electron'
import type { DesktopValue } from '../../../packages/contracts'
import { isWorkflowGraph } from '../../../packages/contracts/workflow'
import type { DefinitionExportRequest, JsonExportResult } from '../preload/json-export'
import { saveJsonArtifact } from './json-export'

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i

export function isDefinitionExportRequest(value: unknown): value is DefinitionExportRequest {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const { kind, revisionId, locale } = value as Record<string, unknown>
  return (kind === 'agent' || kind === 'workflow') && typeof revisionId === 'string' && uuid.test(revisionId) &&
    (locale === undefined || locale === 'ru' || locale === 'en') && Object.keys(value).every(key => ['kind', 'revisionId', 'locale'].includes(key))
}

function agentArtifact(value: DesktopValue, revisionId: string) {
  if (!('agents' in value)) return
  for (const agent of value.agents) {
    const revision = agent.revisions.find(candidate => candidate.id === revisionId)
    if (!revision) continue
    const { number, name, settings } = revision
    if (!uuid.test(agent.id) || !Number.isSafeInteger(number) || number < 1 || name !== settings.name) return
    const { description, avatar, avatarTone, model, thinking, instructions, piTools, mcpTools } = settings
    if ([name, description, avatar, avatarTone, model, thinking, instructions].some(field => typeof field !== 'string') ||
        [piTools, mcpTools].some(tools => !Array.isArray(tools) || tools.some(tool => typeof tool !== 'string'))) return
    return {
      format: 'pi-pa.agent-definition',
      version: 1,
      agentId: agent.id,
      revision: {
        id: revisionId, number, name,
        settings: { name, description, avatar, avatarTone, model, thinking, instructions, piTools, mcpTools },
      },
    }
  }
}

function workflowArtifact(value: DesktopValue, revisionId: string) {
  if (!('graph' in value) || value.id !== revisionId || !uuid.test(value.workflowId) ||
      !Number.isSafeInteger(value.number) || value.number < 1 ||
      !Number.isSafeInteger(value.draftVersion) || value.draftVersion < 1 ||
      !isWorkflowGraph(value.graph) || value.name !== value.graph.name) return
  const { workflowId, number, draftVersion, name, graph } = value
  return {
    format: 'pi-pa.workflow-definition',
    version: 1,
    workflowId,
    revision: {
      id: revisionId, number, name, draftVersion,
      graph: {
        name: graph.name,
        nodes: graph.nodes.map(({ id, kind, label, position, detail, agentRevisionId, resultFormat, reviewPolicy, maxVisits, predicate, executableCheck, browser, reviewRetry, previousAgentOutput }) => ({
          browser, reviewRetry, previousAgentOutput,
          id, kind, label, position: { x: position.x, y: position.y }, detail, agentRevisionId, resultFormat, reviewPolicy, maxVisits,
          predicate: predicate && {
            operator: predicate.operator, value: predicate.value,
            source: predicate.source.type === 'run_input'
              ? { type: 'run_input' }
              : { type: 'agent_output', nodeId: predicate.source.nodeId },
          },
          executableCheck: executableCheck && { executable: executableCheck.executable, args: executableCheck.args, timeoutMs: executableCheck.timeoutMs },
        })),
        edges: graph.edges.map(({ id, source, target, branch }) => ({ id, source, target, branch })),
      },
    },
  }
}

export async function exportDefinition(
  window: BrowserWindow, request: DefinitionExportRequest, read: () => Promise<DesktopValue>, canWrite: () => boolean,
): Promise<JsonExportResult> {
  let value: DesktopValue
  try { value = await read() }
  catch { return { status: 'error', reason: 'unavailable' } }
  let json: string
  try {
    const artifact = request.kind === 'agent' ? agentArtifact(value, request.revisionId) : workflowArtifact(value, request.revisionId)
    if (!artifact) return { status: 'error', reason: 'invalid_snapshot' }
    json = JSON.stringify(artifact, null, 2) + '\n'
  } catch { return { status: 'error', reason: 'invalid_snapshot' } }
  const english = request.locale === 'en'
  return saveJsonArtifact(window, json, {
    title: request.kind === 'agent'
      ? english ? 'Save agent revision' : 'Сохранить ревизию агента'
      : english ? 'Save workflow revision' : 'Сохранить ревизию схемы',
    ...(english ? { buttonLabel: 'Save' } : {}),
    defaultPath: `pi-pa-${request.kind}-${request.revisionId}.json`,
  }, canWrite)
}
