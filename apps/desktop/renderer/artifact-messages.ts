import type { ArtifactCaptureResult, ArtifactExportResult, ArtifactReadResult } from '../../../packages/contracts/artifacts'
import type { InterfaceLocale } from './locale'

type CaptureIssue = Exclude<ArtifactCaptureResult['status'], 'stored'>
type ReadIssue = Exclude<ArtifactReadResult['status'], 'text'>
type ExportIssue = Extract<ArtifactExportResult, { status: 'error' }>['reason']

type ArtifactMessages = {
  title: string; capture: string; captureTitle: string; reading: string; saving: string; saved: string;
  confirm: string; retry: string; refreshPreview: string; cancel: string; close: string; source: string;
  size: string; format: string; content: string; emptyFile: string; emptyList: string; refresh: string; loadMore: string;
  browse: string; requesting: string; previewFailed: string; listFailed: string; readFailed: string; retryRead: string;
  captureUnconfirmed: string; export: string; exportCancelled: string; exported: string; exportUnconfirmed: string;
  captureIssues: Record<CaptureIssue, string>; readIssues: Record<ReadIssue, string>; exportIssues: Record<ExportIssue, string>;
}

export const artifactMessages: Record<InterfaceLocale, ArtifactMessages> = {
  ru: {
    title: 'Артефакты', capture: 'Сохранить артефакт', captureTitle: 'Сохранение артефакта',
    reading: 'Читаем файл…', saving: 'Сохраняем артефакт…', saved: 'Артефакт сохранён.',
    confirm: 'Подтвердить сохранение', retry: 'Повторить подтверждение', refreshPreview: 'Обновить предпросмотр',
    cancel: 'Отмена', close: 'Закрыть', source: 'Исходный путь', size: 'Размер', format: 'Формат',
    content: 'Содержимое артефакта', emptyFile: 'Файл пуст.', emptyList: 'Сохранённых артефактов пока нет.',
    refresh: 'Обновить артефакты', loadMore: 'Показать ещё', browse: 'Сохранённые артефакты', requesting: 'Загружаем артефакты…',
    previewFailed: 'Не удалось подготовить предпросмотр артефакта.', listFailed: 'Не удалось загрузить список артефактов.',
    readFailed: 'Не удалось открыть артефакт.', retryRead: 'Повторить чтение',
    captureUnconfirmed: 'Не удалось подтвердить сохранение. Можно повторить тот же запрос.',
    export: 'Экспортировать артефакт', exportCancelled: 'Экспорт отменён.', exported: 'Артефакт экспортирован.',
    exportUnconfirmed: 'Не удалось подтвердить результат экспорта.',
    captureIssues: {
      invalid_path: 'Путь недоступен в этом проекте.', not_found: 'Файл больше не существует.', not_directory: 'Папка источника недоступна.',
      not_file: 'Выберите обычный файл.', blocked: 'Файловая ссылка или специальный файл недоступны.', unreadable: 'Не удалось прочитать файл.',
      changed: 'Файл изменился после предпросмотра. Сначала обновите его.', too_large: 'Файл превышает лимит артефакта в 4 МиБ.',
      binary: 'Это двоичный файл.', invalid_utf8: 'Файл не удалось прочитать как UTF-8.', busy: 'Дождитесь завершения других операций с артефактами.',
      limit: 'Хранилище артефактов достигло лимита.', storage_failed: 'Не удалось записать копию файла в хранилище артефактов.',
    },
    readIssues: {
      binary: 'Двоичный файл доступен для экспорта.', too_large: 'Файл слишком большой для текстового предпросмотра.',
      unavailable: 'Сохранённый файл недоступен.', corrupt: 'Сохранённый файл не прошёл проверку целостности.',
      busy: 'Другие артефакты ещё читаются. Повторите чтение через несколько секунд.',
    },
    exportIssues: {
      busy: 'Дождитесь завершения другой операции.', unavailable: 'Сохранённый файл недоступен.',
      invalid_snapshot: 'Не удалось проверить сохранённые байты.', limit: 'Файл превышает лимит экспорта.',
      invalid_destination: 'Выберите доступную локальную папку и допустимое имя файла.',
      exists: 'Файл с таким именем уже существует.', unsupported_filesystem: 'Файловая система не поддерживает безопасное сохранение.',
      write_failed: 'Не удалось записать файл.',
    },
  },
  en: {
    title: 'Artifacts', capture: 'Save artifact', captureTitle: 'Save an artifact',
    reading: 'Reading the file…', saving: 'Saving the artifact…', saved: 'Artifact saved.',
    confirm: 'Confirm save', retry: 'Retry confirmation', refreshPreview: 'Refresh preview',
    cancel: 'Cancel', close: 'Close', source: 'Source path', size: 'Size', format: 'Format',
    content: 'Artifact content', emptyFile: 'The file is empty.', emptyList: 'No saved artifacts yet.',
    refresh: 'Refresh artifacts', loadMore: 'Show more', browse: 'Saved artifacts', requesting: 'Loading artifacts…',
    previewFailed: 'Could not prepare an artifact preview.', listFailed: 'Could not load the artifact list.',
    readFailed: 'Could not open the artifact.', retryRead: 'Retry preview',
    captureUnconfirmed: 'Could not confirm the save. You can retry the same request.',
    export: 'Export artifact', exportCancelled: 'Export cancelled.', exported: 'Artifact exported.',
    exportUnconfirmed: 'Could not confirm the export outcome.',
    captureIssues: {
      invalid_path: 'This path is unavailable in the project.', not_found: 'The file no longer exists.', not_directory: 'The source folder is unavailable.',
      not_file: 'Select a regular file.', blocked: 'This link or special file is unavailable.', unreadable: 'Could not read the file.',
      changed: 'The file changed after preview. Refresh the preview first.', too_large: 'The file exceeds the 4 MiB artifact limit.',
      binary: 'This is a binary file.', invalid_utf8: 'The file could not be read as UTF-8.', busy: 'Wait for other artifact operations to finish.',
      limit: 'The artifact store reached its limit.', storage_failed: 'Could not write a copy of the file to the artifact store.',
    },
    readIssues: {
      binary: 'The binary file is available to export.', too_large: 'The file is too large for a text preview.',
      unavailable: 'The saved file is unavailable.', corrupt: 'The saved file failed its integrity check.',
      busy: 'Other artifacts are being read. Try again in a few seconds.',
    },
    exportIssues: {
      busy: 'Wait for the other operation to finish.', unavailable: 'The saved file is unavailable.',
      invalid_snapshot: 'Could not verify the saved bytes.', limit: 'The file exceeds the export limit.',
      invalid_destination: 'Select an accessible local folder and a valid filename.',
      exists: 'A file with that name already exists.', unsupported_filesystem: 'The file system does not support safe saving.',
      write_failed: 'Could not write the file.',
    },
  },
}
