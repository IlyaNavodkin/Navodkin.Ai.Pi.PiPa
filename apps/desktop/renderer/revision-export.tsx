import { useRef, useState } from 'react'
import { Button } from '@mantine/core'
import type { DefinitionExportRequest, JsonExportResult } from '../preload/json-export'
import { useInterfaceLocale } from './locale-provider'

type ExportError = Extract<JsonExportResult, { status: 'error' }>['reason']

const ruErrors: Record<ExportError, string> = {
  busy: 'Другой файл уже сохраняется.',
  unavailable: 'Не удалось получить опубликованную ревизию.',
  invalid_snapshot: 'Не удалось проверить опубликованную ревизию.',
  limit: 'Ревизия превышает предел экспорта.',
  invalid_destination: 'Выберите допустимое имя файла .json в локальной папке.',
  exists: 'Файл уже существует. Выберите другое имя.',
  unsupported_filesystem: 'Выбранная папка не поддерживает атомарное создание файла. Выберите другую папку.',
  write_failed: 'Не удалось сохранить ревизию.',
}

const enErrors: Record<ExportError, string> = {
  busy: 'Another file is being saved.', unavailable: 'Could not load the published revision.',
  invalid_snapshot: 'Could not verify the published revision.', limit: 'The revision exceeds the export size limit.',
  invalid_destination: 'Choose a valid .json filename in a local folder.', exists: 'The file already exists. Choose a different name.',
  unsupported_filesystem: 'This folder does not support creating the file atomically. Choose a different folder.',
  write_failed: 'Could not save the revision.',
}

const labels = {
  ru: { save: 'Экспортировать JSON', saving: 'Сохраняем ревизию…', saved: 'Ревизия сохранена в файл',
    cancelled: 'Экспорт отменён.', errors: ruErrors },
  en: { save: 'Export JSON', saving: 'Saving revision…', saved: 'Revision saved to', cancelled: 'Export cancelled.', errors: enErrors },
}

export function RevisionExport({ request }: { request: DefinitionExportRequest }) {
  const { locale } = useInterfaceLocale()
  const text = labels[locale]
  const pending = useRef(false)
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<JsonExportResult>()

  async function save() {
    if (pending.current) return
    pending.current = true
    setBusy(true)
    setResult(undefined)
    try { setResult(await window.piPa.exportDefinition({ ...request, locale })) }
    catch { setResult({ status: 'error', reason: 'unavailable' }) }
    finally { pending.current = false; setBusy(false) }
  }

  return <div className="revision-export">
    <Button type="button" className="button button-small" variant="default" disabled={busy} onClick={() => { void save() }}>
      {text.save}
    </Button>
    {busy && <p role="status">{text.saving}</p>}
    {result?.status === 'exported' && <p role="status">{text.saved} <bdi>{result.name}</bdi>.</p>}
    {result?.status === 'cancelled' && <p role="status">{text.cancelled}</p>}
    {result?.status === 'error' && <p role="alert" className="error-text">{text.errors[result.reason]}</p>}
  </div>
}
