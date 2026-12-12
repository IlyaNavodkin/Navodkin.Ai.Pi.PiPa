import { MAX_ATTACHED_FILE_CHARACTERS, MAX_PROJECT_DIRECTORY_ENTRIES, MAX_PROJECT_PREVIEW_BYTES, type ProjectFileIssue } from '../../../packages/contracts/files'
import { MAX_PROJECT_DIFF_BYTES, type ProjectDiffIssue, type ProjectDiffMode } from '../../../packages/contracts/project-diff'
import type { ProjectRevertPreview, ProjectRevertResult } from '../../../packages/contracts/project-revert'
import type { InterfaceLocale } from './locale'

type RevertOutcome = Exclude<ProjectRevertPreview['status'], 'ready'> | ProjectRevertResult['status']

const ru = {
  context: {
    tools: 'Инструменты контекста', files: 'Файлы', browser: 'Браузер', diff: 'Diff', terminal: 'Терминал',
    example: 'Пример данных', demoFiles: 'Файлы демо-проекта', demoAddress: 'atlas-notes / обзор',
    demoBrowserDescription: 'Темы, заметки и быстрый поиск по рабочим материалам.',
    demoBrowserPlaceholder: 'Здесь появится общая вкладка Electron.', demoDiff: 'README.md · изменения', demoTerminal: 'Пример вывода',
  },
  files: {
    region: 'Файлы проекта', path: 'Путь к папке', parent: 'К родительской папке', refresh: 'Обновить файлы',
    entries: 'Файлы и папки', blocked: 'Недоступно', emptyDirectory: 'Папка пуста.',
    truncated: `Показано до ${MAX_PROJECT_DIRECTORY_ENTRIES} элементов.`,
    openingFolder: ['Открываем папку «', '»…'], preview: 'Предпросмотр файла', attachmentsFull: 'В сообщении уже четыре файла',
    attachmentLimit: `Вложение поддерживает до ${MAX_ATTACHED_FILE_CHARACTERS.toLocaleString('ru-RU')} символов`,
    attach: 'Прикрепить к чату', emptyFile: 'Файл пуст.', reading: 'Читаем файл…',
    issues: {
      invalid_path: 'Этот путь недоступен в проекте.', not_found: 'Файл или папка больше не существует.',
      not_directory: 'По этому пути нет папки.', not_file: 'По этому пути нет обычного файла.',
      blocked: 'Файловая ссылка или специальный файл недоступны.', unreadable: 'Не удалось прочитать файл или папку.',
      changed: 'Файл или папка изменились во время чтения. Обновите список.',
      too_large: `Файл превышает лимит предпросмотра в ${MAX_PROJECT_PREVIEW_BYTES / 1024} КБ.`,
      binary: 'Для двоичного файла нет текстового предпросмотра.', invalid_utf8: 'Файл не удалось прочитать как UTF-8.',
    } satisfies Record<ProjectFileIssue, string>,
  },
  diff: {
    region: 'Изменения Git', changes: 'Группа изменений', refresh: 'Обновить изменения', patch: 'Текст изменений',
    reading: 'Читаем изменения Git…', truncated: `Показано начало изменений, до ${MAX_PROJECT_DIFF_BYTES / 1024} КБ.`,
    modes: { staged: 'Подготовленные', unstaged: 'Неподготовленные' } satisfies Record<ProjectDiffMode, string>,
    empty: { staged: 'Нет подготовленных изменений.', unstaged: 'Нет изменений в отслеживаемых файлах.' } satisfies Record<ProjectDiffMode, string>,
    issues: {
      no_repository: 'В выбранной папке нет репозитория Git. Откройте корневую папку репозитория.',
      git_unavailable: 'Git недоступен. Добавьте установленный Git в PATH и перезапустите приложение.',
      unsupported_repository: 'Этот репозиторий использует внешние данные, ссылки или превышает предел чтения Diff.',
      changed: 'Данные репозитория изменились во время чтения. Обновите список изменений.',
      busy: 'Другая проверка Git ещё выполняется. Обновите изменения через несколько секунд.',
      timeout: 'Git не успел подготовить изменения. Попробуйте обновить их.', error: 'Не удалось прочитать изменения Git.',
    } satisfies Record<ProjectDiffIssue, string>,
  },
  revert: {
    action: 'Восстановить из индекса', title: 'Восстановление из индекса', reading: 'Сверяем файл с индексом Git…',
    unavailable: 'Не удалось получить сравнение с индексом Git.',
    preview: 'Подтверждение заменит рабочую версию файла содержимым из индекса Git.',
    patch: 'Изменения при восстановлении', applying: 'Восстанавливаем файл…',
    lost: 'Связь прервалась. Исход восстановления неизвестен. Можно снова отправить тот же запрос.',
    recoveryCopy: 'Сохранённая копия находится в', cancel: 'Отмена', close: 'Закрыть', closeDialog: 'Закрыть диалог восстановления',
    retry: 'Повторить запрос подтверждения', confirm: 'Подтвердить восстановление',
  },
  browser: {
    region: 'Общий браузер', tabs: 'Вкладки браузера', tab: 'Вкладка', closeTab: (title: string) => `Закрыть вкладку «${title}»`,
    newTab: 'Новая вкладка', back: 'Назад', forward: 'Вперёд', stop: 'Остановить загрузку', reload: 'Обновить страницу',
    address: 'Адрес браузера', open: 'Открыть',
    annotation: 'Аннотация', shared: 'Общая вкладка с Pi', navigationStatus: 'Pi может читать и открывать страницы',
    reading: 'Pi читает страницу', acting: 'Pi выполняет действие', marking: 'Вы выбираете фрагмент',
    sharedHint: 'Вы можете пользоваться страницей одновременно с Pi.',
    note: 'Текст аннотации', attachNote: 'Прикрепить аннотацию', annotationsFull: 'К сообщению можно прикрепить четыре аннотации.',
    errors: {
      layout: 'Не удалось разместить вкладку браузера.', command: 'Не удалось выполнить команду браузера.',
      annotation: 'Не удалось создать аннотацию.',
    },
    host: 'Живая вкладка Electron',
  },
}

const en: typeof ru = {
  context: {
    tools: 'Context tools', files: 'Files', browser: 'Browser', diff: 'Diff', terminal: 'Terminal',
    example: 'Sample data', demoFiles: 'Demo project files', demoAddress: 'atlas-notes / overview',
    demoBrowserDescription: 'Topics, notes, and quick search across project materials.',
    demoBrowserPlaceholder: 'The shared Electron tab opens here.', demoDiff: 'README.md · changes', demoTerminal: 'Sample output',
  },
  files: {
    region: 'Project files', path: 'Folder path', parent: 'Go to parent folder', refresh: 'Refresh files',
    entries: 'Files and folders', blocked: 'Unavailable', emptyDirectory: 'This folder is empty.',
    truncated: `Showing up to ${MAX_PROJECT_DIRECTORY_ENTRIES} entries.`,
    openingFolder: ['Opening “', '”…'], preview: 'File preview', attachmentsFull: 'This message already has four files',
    attachmentLimit: `File attachments support up to ${MAX_ATTACHED_FILE_CHARACTERS.toLocaleString('en-US')} characters`,
    attach: 'Attach to chat', emptyFile: 'The file is empty.', reading: 'Reading the file…',
    issues: {
      invalid_path: 'This path is unavailable in the project.', not_found: 'The file or folder no longer exists.',
      not_directory: 'There is no folder at this path.', not_file: 'There is no regular file at this path.',
      blocked: 'This link or special file is unavailable.', unreadable: 'Could not read the file or folder.',
      changed: 'The file or folder changed while it was being read. Refresh the list.',
      too_large: `The file exceeds the ${MAX_PROJECT_PREVIEW_BYTES / 1024} KiB preview limit.`,
      binary: 'Text preview is unavailable for binary files.', invalid_utf8: 'Could not read the file as UTF-8.',
    },
  },
  diff: {
    region: 'Git changes', changes: 'Change group', refresh: 'Refresh changes', patch: 'Diff text',
    reading: 'Reading Git changes…', truncated: `Showing the first ${MAX_PROJECT_DIFF_BYTES / 1024} KiB of changes.`,
    modes: { staged: 'Staged', unstaged: 'Unstaged' },
    empty: { staged: 'No staged changes.', unstaged: 'No changes to tracked files.' },
    issues: {
      no_repository: 'There is no Git repository in this folder. Open the repository root.',
      git_unavailable: 'Git is unavailable. Add your Git installation to PATH and restart the app.',
      unsupported_repository: 'This repository uses external data or links, or exceeds the diff size limit.',
      changed: 'The repository changed while it was being read. Refresh the changes.',
      busy: 'Another Git check is running. Refresh the changes in a few seconds.',
      timeout: 'Git took too long to prepare the changes. Try refreshing them.', error: 'Could not read the Git changes.',
    },
  },
  revert: {
    action: 'Restore from index', title: 'Restore from the Git index', reading: 'Comparing the file with the Git index…',
    unavailable: 'Could not compare the file with the Git index.',
    preview: 'Confirm to replace the working copy with the version in the Git index.',
    patch: 'Changes to restore', applying: 'Restoring the file…',
    lost: 'The connection was interrupted. The restore outcome is unknown. You can resend the same request.',
    recoveryCopy: 'Saved copy', cancel: 'Cancel', close: 'Close', closeDialog: 'Close restore dialog',
    retry: 'Retry confirmation', confirm: 'Confirm restore',
  },
  browser: {
    region: 'Shared browser', tabs: 'Browser tabs', tab: 'Tab', closeTab: title => `Close tab “${title}”`,
    newTab: 'New tab', back: 'Back', forward: 'Forward', stop: 'Stop loading', reload: 'Reload page',
    address: 'Browser address', open: 'Open',
    annotation: 'Annotation', shared: 'Shared tab with Pi', navigationStatus: 'Pi can read and open pages',
    reading: 'Pi is reading the page', acting: 'Pi is taking an action', marking: 'Selecting a region',
    sharedHint: 'You can use the page at the same time as Pi.',
    note: 'Annotation text', attachNote: 'Attach annotation', annotationsFull: 'You can attach four annotations to a message.',
    errors: {
      layout: 'Could not place the browser tab.', command: 'Could not complete the browser command.',
      annotation: 'Could not create the annotation.',
    },
    host: 'Live Electron tab',
  },
}

export const projectMessages: Record<InterfaceLocale, typeof ru> = { ru, en }

export const englishRevertOutcomes: Record<RevertOutcome, string> = {
  unchanged: 'The file already matches the Git index.',
  unsupported: `Restore is available for regular tracked UTF-8 files up to ${MAX_PROJECT_PREVIEW_BYTES / 1024} KiB.`,
  conflict: 'The file or index changed, or another restore is running. Prepare a new preview.',
  recovery: 'An earlier restore needs your review. Check the file and its saved copy before making changes.',
  failed: 'Could not complete the restore. Prepare a new preview before trying again.',
  applied: 'The file was restored from the Git index.',
  unknown: 'The restore outcome is unknown. Check the file and its saved copy before making changes.',
}
