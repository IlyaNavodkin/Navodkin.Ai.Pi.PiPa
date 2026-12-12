import { createHash } from 'node:crypto'
import { dialog, type BrowserWindow, type SaveDialogOptions, type SaveDialogReturnValue } from 'electron'
import {
  isArtifactExportRequest, isArtifactHash, MAX_ARTIFACT_BYTES,
  type ArtifactExportContent, type ArtifactExportRequest, type ArtifactExportResult,
} from '../../../packages/contracts/artifacts'
import { isProjectFileSegment, isProjectPathShape } from '../../../packages/contracts/files'
import { publishExclusiveExport } from './file-export'

type ExportError = Extract<ArtifactExportResult, { status: 'error' }>['reason']
type ShowSaveDialog = (window: BrowserWindow, options: SaveDialogOptions) => Promise<SaveDialogReturnValue>

function failure(reason: ExportError): ArtifactExportResult { return { status: 'error', reason } }

export { isArtifactExportRequest }

export async function exportArtifact(
  window: BrowserWindow, request: ArtifactExportRequest, read: () => Promise<ArtifactExportContent>, canWrite: () => boolean,
  showSaveDialog: ShowSaveDialog = (owner, options) => dialog.showSaveDialog(owner, options),
): Promise<ArtifactExportResult> {
  if (!isArtifactExportRequest(request)) return failure('invalid_snapshot')
  if (!canWrite()) return { status: 'cancelled' }
  let content: ArtifactExportContent
  try { content = await read() }
  catch { return failure('unavailable') }
  if (!content || content.kind !== 'artifact_export_content') return failure('invalid_snapshot')
  if (content.status === 'busy') return failure('busy')
  if (content.status === 'unavailable') return failure('unavailable')
  if (content.status !== 'ok') return failure('invalid_snapshot')
  const { artifact, base64 } = content
  if (!artifact || artifact.projectId !== request.projectId || artifact.id !== request.artifactId ||
      !isProjectPathShape(artifact.segments) || !artifact.segments.every(isProjectFileSegment) ||
      !artifact.segments.length || !isArtifactHash(artifact.sha256) ||
      !Number.isSafeInteger(artifact.sizeBytes) || artifact.sizeBytes < 0 || typeof base64 !== 'string') return failure('invalid_snapshot')
  if (artifact.sizeBytes > MAX_ARTIFACT_BYTES || base64.length > 4 * Math.ceil(MAX_ARTIFACT_BYTES / 3)) return failure('limit')
  if (base64.length !== 4 * Math.ceil(artifact.sizeBytes / 3)) return failure('invalid_snapshot')
  const bytes = Buffer.from(base64, 'base64')
  if (bytes.byteLength !== artifact.sizeBytes || bytes.toString('base64') !== base64 ||
      createHash('sha256').update(bytes).digest('hex') !== artifact.sha256) return failure('invalid_snapshot')
  if (!canWrite()) return { status: 'cancelled' }

  const en = request.locale === 'en'
  try {
    const result = await showSaveDialog(window, {
      title: en ? 'Export artifact' : 'Экспорт артефакта',
      buttonLabel: en ? 'Save' : 'Сохранить',
      defaultPath: artifact.segments.at(-1),
      properties: ['dontAddToRecent'],
    })
    if (result.canceled || !canWrite()) return { status: 'cancelled' }
    if (!result.filePath) return failure('invalid_destination')
    return await publishExclusiveExport(result.filePath, bytes, canWrite)
  } catch { return failure('write_failed') }
}
