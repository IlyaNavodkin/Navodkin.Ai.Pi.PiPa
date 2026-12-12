import type { BrowserWindow } from 'electron'
import type { DesktopValue } from '../../../packages/contracts'
import { isArtifactHash, MAX_ARTIFACT_BYTES, MAX_ARTIFACTS_PER_PROFILE, type ArtifactMetadata } from '../../../packages/contracts/artifacts'
import { isProjectFileSegment, isProjectPathShape } from '../../../packages/contracts/files'
import { MAX_WORKFLOW_ACTIVATION_ATTEMPTS, MAX_WORKFLOW_REWORK_FEEDBACK_LENGTH, MAX_WORKFLOW_RUN_ACTIVATIONS } from '../../../packages/contracts/workflow-run'
import type { WorkflowRunExportRequest, WorkflowRunExportResult } from '../preload/workflow-run-export'
import { saveJsonArtifact } from './json-export'

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i
const maxOutputLength = 4096

type ExportError = Extract<WorkflowRunExportResult, { status: 'error' }>['reason']

export function isWorkflowRunExportRequest(value: unknown): value is WorkflowRunExportRequest {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const { projectId, runId, locale } = value as Record<string, unknown>
  return typeof projectId === 'string' && uuid.test(projectId) && typeof runId === 'string' && uuid.test(runId) &&
    (locale === undefined || locale === 'ru' || locale === 'en') && Object.keys(value).every(key => ['projectId', 'runId', 'locale'].includes(key))
}

function failure(reason: ExportError): WorkflowRunExportResult { return { status: 'error', reason } }

function boundedText(value: string | undefined, limit: number, truncated = false) {
  if (value === undefined) return undefined
  if (typeof value !== 'string') throw new Error('Malformed workflow run text')
  if (value.length <= limit) return { text: value, truncated }
  const last = value.charCodeAt(limit - 1)
  const end = last >= 0xd800 && last <= 0xdbff ? limit - 1 : limit
  return { text: value.slice(0, end), truncated: true }
}

function exportJson(value: DesktopValue, request: WorkflowRunExportRequest, artifacts: ArtifactMetadata[]): string | undefined {
  if (!('activations' in value) || value.id !== request.runId || value.projectId !== request.projectId ||
      !uuid.test(value.revisionId) || !Number.isSafeInteger(value.revisionNumber) || value.revisionNumber < 1 ||
      !Array.isArray(value.activations) || value.activations.length > MAX_WORKFLOW_RUN_ACTIVATIONS * (value.rework ? 2 : 1) ||
      !Array.isArray(value.approvals) || value.approvals.length > value.activations.length) return undefined
  const nodes = new Map(value.activations.map(step => [step.id, step.nodeId]))
  if (nodes.size !== value.activations.length || value.approvals.some(item => (
    item.runId !== request.runId || item.projectId !== request.projectId || nodes.get(item.activationId) !== item.nodeId ||
    !/^[a-f0-9]{64}$/.test(item.evidenceHash)
  ))) return undefined
  if (new Set(artifacts.map(artifact => artifact.id)).size !== artifacts.length || artifacts.some(artifact => (
    !uuid.test(artifact.id) || artifact.projectId !== value.projectId || !artifact.scope || artifact.scope.runId !== value.id ||
    !nodes.has(artifact.scope.activationId) || !isArtifactHash(artifact.sha256) ||
    !Number.isSafeInteger(artifact.sizeBytes) || artifact.sizeBytes < 0 || artifact.sizeBytes > MAX_ARTIFACT_BYTES ||
    (artifact.mime !== 'text/plain' && artifact.mime !== 'application/octet-stream') || !isProjectPathShape(artifact.segments) ||
    artifact.segments.length === 0 || !artifact.segments.every(isProjectFileSegment)
  ))) return undefined
  const rework = value.rework
  if (rework && (!uuid.test(rework.id) || !nodes.has(rework.sourceActivationId) || !nodes.has(rework.replacementActivationId))) return undefined
  const partialAcceptance = value.partialAcceptance
  if ((value.status === 'accepted_partial') !== (partialAcceptance !== undefined) || partialAcceptance && (
    value.activations.find(step => step.id === partialAcceptance.activationId)?.turnId !== partialAcceptance.turnId ||
    !isArtifactHash(partialAcceptance.evidenceHash) || !Number.isFinite(Date.parse(partialAcceptance.decidedAt))
  )) return undefined
  const parallel = value.parallel
  if (parallel && (!/^[a-f0-9]{40}$/.test(parallel.baseOid) || parallel.lanes.length !== 2 ||
    parallel.lanes[0].projectId === parallel.lanes[1].projectId || parallel.lanes[0].nodeId === parallel.lanes[1].nodeId ||
    parallel.lanes.some(lane => !uuid.test(lane.projectId) || lane.projectId === value.projectId ||
      (lane.activationId !== undefined && nodes.get(lane.activationId) !== lane.nodeId)))) return undefined
  const record = {
    format: 'pi-pa.workflow-run',
    version: 1,
    capturedAt: new Date().toISOString(),
    run: {
      id: value.id,
      projectId: value.projectId,
      revision: { id: value.revisionId, name: value.workflowName, number: value.revisionNumber },
      status: value.status,
      desiredState: value.desiredState,
      createdAt: value.createdAt,
      updatedAt: value.updatedAt,
      input: boundedText(value.input, 8192),
      error: boundedText(value.error, 1024),
    },
    rework: rework && {
      id: rework.id,
      sourceActivationId: rework.sourceActivationId,
      replacementActivationId: rework.replacementActivationId,
      feedback: boundedText(rework.feedback, MAX_WORKFLOW_REWORK_FEEDBACK_LENGTH),
      previousStatus: rework.previousStatus,
      createdAt: rework.createdAt,
    },
    partialAcceptance,
    ...(parallel ? { parallel: { fanoutNodeId: parallel.fanoutNodeId, joinNodeId: parallel.joinNodeId,
      baseOid: parallel.baseOid, status: parallel.status, lanes: parallel.lanes.map(({ projectId, nodeId, activationId }) => ({ projectId, nodeId, activationId })) } } : {}),
    activations: value.activations.map(step => ({
      id: step.id,
      nodeId: step.nodeId,
      label: step.label,
      kind: step.kind,
      status: step.status,
      supersededByReworkId: step.supersededByReworkId,
      visitNumber: step.visitNumber,
      branch: step.branch,
      turnId: step.turnId,
      conversationId: step.conversationId,
      output: boundedText(step.text, maxOutputLength),
      correctedOutput: boundedText(step.correctedResult, maxOutputLength),
      error: boundedText(step.error, 1024),
      checkExecution: step.checkExecution && {
        status: step.checkExecution.status,
        exitCode: step.checkExecution.exitCode,
        reason: boundedText(step.checkExecution.reason, 1024),
        stdout: boundedText(step.checkExecution.stdout, maxOutputLength, step.checkExecution.stdoutTruncated),
        stderr: boundedText(step.checkExecution.stderr, maxOutputLength, step.checkExecution.stderrTruncated),
      },
      attempts: step.attempts?.slice(0, MAX_WORKFLOW_ACTIVATION_ATTEMPTS).map(attempt => ({
        number: attempt.number,
        turnId: attempt.turnId,
        conversationId: attempt.conversationId,
        status: attempt.status,
        error: boundedText(attempt.error, 1024),
      })),
    })),
    approvals: value.approvals.map(item => ({
      id: item.id,
      activationId: item.activationId,
      nodeId: item.nodeId,
      status: item.status,
      supersededByReworkId: item.supersededByReworkId,
      version: item.version,
      question: item.question,
      evidenceHash: item.evidenceHash,
      evidence: {
        kind: item.evidence.kind,
        turnId: item.evidence.kind === 'agent_text' ? item.evidence.turnId : undefined,
        ...boundedText(item.evidence.text, maxOutputLength),
      },
    })),
    ...(artifacts.length ? { artifacts: artifacts.map(({ id, scope, segments, sha256, sizeBytes, mime, createdAt }) =>
      ({ id, scope, segments, sha256, sizeBytes, mime, createdAt })) } : {}),
  }
  return JSON.stringify(record, null, 2) + '\n'
}

export async function exportWorkflowRun(
  window: BrowserWindow, request: WorkflowRunExportRequest, read: () => Promise<DesktopValue>, canWrite: () => boolean,
  readArtifacts: (before?: string) => Promise<DesktopValue>,
): Promise<WorkflowRunExportResult> {
  let run: DesktopValue
  const artifacts: ArtifactMetadata[] = []
  try {
    run = await read()
    if (!('activations' in run) || run.id !== request.runId || run.projectId !== request.projectId) return failure('invalid_snapshot')
    const seen = new Set<string>()
    let before: string | undefined
    do {
      const page = await readArtifacts(before)
      if (!('kind' in page) || page.kind !== 'artifact_page' || artifacts.length + page.artifacts.length > MAX_ARTIFACTS_PER_PROFILE) {
        return failure('invalid_snapshot')
      }
      artifacts.push(...page.artifacts)
      before = page.nextBefore
      if (before) {
        if (seen.has(before) || page.artifacts.at(-1)?.id !== before) return failure('invalid_snapshot')
        seen.add(before)
      }
    } while (before)
  }
  catch { return failure('unavailable') }
  let json: string | undefined
  try { json = exportJson(run, request, artifacts) }
  catch { return failure('invalid_snapshot') }
  if (json === undefined) return failure('invalid_snapshot')
  return saveJsonArtifact(window, json, {
    title: request.locale === 'en' ? 'Save run snapshot' : 'Сохранить снимок запуска',
    ...(request.locale === 'en' ? { buttonLabel: 'Save' } : {}),
    defaultPath: 'pi-pa-run-' + request.runId + '.json',
  }, canWrite)
}
