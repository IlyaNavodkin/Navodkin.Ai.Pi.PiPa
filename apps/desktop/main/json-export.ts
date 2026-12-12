import { extname } from 'node:path'
import { dialog, type BrowserWindow } from 'electron'
import type { JsonExportResult } from '../preload/json-export'
import { publishExclusiveExport } from './file-export'

const maxExportBytes = 2 * 1024 * 1024
type ExportError = Extract<JsonExportResult, { status: 'error' }>['reason']

function failure(reason: ExportError): JsonExportResult { return { status: 'error', reason } }

export async function saveJsonArtifact(
  window: BrowserWindow, json: string, options: { title: string; defaultPath: string; buttonLabel?: string }, canWrite: () => boolean,
): Promise<JsonExportResult> {
  const sizeBytes = Buffer.byteLength(json)
  if (sizeBytes > maxExportBytes) return failure('limit')
  if (!canWrite()) return { status: 'cancelled' }
  try {
    const result = await dialog.showSaveDialog(window, {
      buttonLabel: 'Сохранить',
      ...options,
      filters: [{ name: 'JSON', extensions: ['json'] }],
      properties: ['dontAddToRecent'],
    })
    if (result.canceled || !canWrite()) return { status: 'cancelled' }
    if (!result.filePath) return failure('invalid_destination')
    return await publishExclusiveExport(result.filePath, Buffer.from(json, 'utf8'), canWrite,
      name => extname(name).toLowerCase() === '.json')
  } catch { return failure('write_failed') }
}
