import type { HumanQuestion } from '../../../../packages/contracts/human-questions'
import type { WorkflowApproval, WorkflowAttempt, WorkflowCheckExecution, WorkflowRunStatus } from '../../../../packages/contracts/workflow-run'
import type { WorkflowRunExportResult } from '../../preload/workflow-run-export'
import type { InterfaceLocale } from '../locale'

type DisplayStatus = WorkflowRunStatus | WorkflowApproval['status'] | WorkflowAttempt['status'] | 'skipped'
type ExportError = Extract<WorkflowRunExportResult, { status: 'error' }>['reason']

const ru = {
  status: {
    queued: 'В очереди', running: 'Выполняется', waiting_approval: 'Ждёт решения', succeeded: 'Завершено',
    failed: 'Ошибка', cancelled: 'Остановлено', interrupted: 'Исход неизвестен', pausing: 'Пауза после текущего шага',
    paused: 'Приостановлен', cancelling: 'Остановка…', pending: 'Ждёт решения', approved: 'Одобрено',
    rejected: 'Отклонено', skipped: 'Пропущено', expired: 'Срок решения истёк', accepted_partial: 'Принят частичный результат',
  } satisfies Record<DisplayStatus, string>,
  commandError: 'Не удалось выполнить команду.',
  close: 'Закрыть', cancel: 'Отмена',
  start: {
    title: 'Новый запуск workflow', project: 'Проект', loading: 'Загрузка ревизий…', empty: 'Опубликуйте схему перед запуском.',
    revision: 'Ревизия схемы', choose: 'Выберите опубликованную схему', input: 'Входные данные запуска',
    preparing: 'Подготавливаем запуск…', running: 'Запускаем схему…', edit: 'Изменить параметры',
    run: 'Запустить схему', confirm: 'Подтвердить и запустить', mismatch: 'Не удалось сверить конфигурацию запуска.',
    unavailable: 'Не удалось подготовить исполняемые проверки.',
    revisionLoading: 'Загружаем выбранную ревизию…', revisionUnavailable: 'Не удалось прочитать выбранную ревизию.',
  },
  parallel: {
    title: 'Параллельные ветки', base: 'Базовый коммит', lane: (number: number) => `Ветка ${number}`,
    worktree: (number: number) => `Рабочая копия для ветки ${number}`,
    references: 'Выберите две готовые рабочие копии одного коммита исходного проекта.',
    choose: 'Выберите рабочую копию', loading: 'Загружаем рабочие копии…',
    unavailable: 'Не удалось загрузить рабочие копии.', refresh: 'Обновить рабочие копии',
    empty: 'Создайте две рабочие копии одного коммита в панели проектов и обновите список.',
    invalid: 'Не удалось проверить две ветки этой ревизии.',
    worktreeLabel: (id: string) => `Рабочая копия ${id}`, projectLabel: (id: string) => `Проект ${id}`,
    openChat: (number: number) => `Открыть чат ветки ${number}`, pending: 'Ожидает запуска', notStarted: 'Не запущена',
    stop: 'Core отменит ожидающие шаги и запросит остановку активных веток Pi. История запуска сохранится.',
  },
  review: {
    title: 'Исполняемые проверки', consent: 'Подтверждение разрешает запуск перечисленных программ с правами вашего пользователя.',
    directory: 'Рабочая папка', expires: 'Подтвердите до', program: 'Программа', args: 'Аргументы', timeout: 'Тайм-аут', milliseconds: 'мс',
  },
  runs: {
    title: 'Запуски', workflows: 'Открыть схемы', new: 'Новый запуск', projectRequired: 'Откройте папку проекта для запуска схемы.',
    list: 'Список запусков', loading: 'Загрузка запусков…', detail: 'Ход выполнения', requests: 'Открыть запросы', input: 'Входные данные',
    feedback: 'Обратная связь для доработки', steps: 'Шаги запуска', approvals: 'История подтверждений',
    superseded: 'Заменено доработкой', evidence: 'Данные для решения', empty: 'В этом проекте ещё нет запусков.',
  },
  step: {
    superseded: 'Заменён доработкой', visit: (number: number) => `Посещение ${number}`, transition: (branch: string) => `Переход ${branch}`,
    openChat: 'Открыть чат шага', waitingForBrowser: 'Ожидает браузер',
    browserHint: 'Откройте панель «Браузер» в чате шага.',
    attempts: (count: number) => `Попытки шага (${count})`, attempt: (number: number) => `Попытка ${number}`,
    attemptChat: (number: number) => `Открыть чат попытки ${number}`, retry: 'Повторить шаг',
    retryDescription: (label: string) => `Шаг «${label}» получит новую попытку с тем же входом и ревизией агента. Предыдущий чат сохранится.`,
    updated: 'Этот шаг уже изменился. Откройте актуальное состояние запуска.', confirmRetry: 'Подтвердить повтор',
  },
  resultResolution: {
    original: 'Исходный результат', corrected: 'Исправленный результат', correct: 'Исправить результат', body: 'Исправленный JSON',
    correctHint: 'Введите одно JSON-значение в ожидаемом формате. Исправление применяется к завершённой попытке и сохраняется рядом с исходным ответом.',
    saveCorrection: 'Сохранить исправление', accept: 'Принять частичный результат', confirmPartial: 'Подтвердить частичное принятие',
    acceptHint: 'Вердикт FAIL останется в истории. Запуск завершится на текущем шаге с частичным результатом.',
    stale: 'Состояние шага изменилось. Откройте актуальный запуск перед подтверждением.',
    unknown: 'Не удалось подтвердить команду. Проверьте состояние запуска перед повтором.',
    pending: 'Сохраняем решение…', receipt: 'Запись о частичном принятии', step: 'Шаг', turn: 'Ход Pi', takenAt: 'Время решения',
  },
  execution: {
    status: {
      queued: 'Проверка ожидает запуска', running: 'Проверка выполняется', pass: 'Проверка пройдена', fail: 'Проверка не пройдена',
      block: 'Запуск заблокирован', unknown: 'Исход проверки неизвестен', cancelled: 'Проверка отменена',
    } satisfies Record<WorkflowCheckExecution['status'], string>,
    reasons: {
      unavailable: 'Исполнитель проверок недоступен.', invalid_configuration: 'Параметры исполняемой проверки недопустимы.',
      identity_changed: 'Программа или рабочая папка изменилась после подтверждения.', launch_denied: 'Windows отклонила запуск программы.',
      cancelled_before_start: 'Отмена получена до запуска программы.', timeout: 'Проверка достигла тайм-аута.',
      cancelled: 'Остановка запрошена после начала исполнения.', lost: 'Связь с исполнителем прервалась.',
      'recovered-unknown': 'После перезапуска обнаружено исполнение без подтверждённого результата.',
      'runner-unconfirmed': 'Подтверждённый результат от исполнителя отсутствует.',
      'approval-missing': 'Для программы отсутствует подтверждение запуска.',
      'approval-invalid': 'Подтверждение этой проверки недействительно для текущего профиля. Создайте новый запуск и подтвердите программу.',
    },
    invalidOutput: 'Не удалось проверить принадлежность вывода.', exit: (code: number) => `Код выхода ${code}`,
    output: 'Вывод проверки', loading: 'Загрузка вывода…', reload: 'Загрузить снова', stdout: 'Стандартный вывод',
    stderr: 'Стандартный поток ошибок', truncated: 'Вывод сокращён.',
  },
  control: {
    region: 'Управление запуском', pause: 'Приостановить запуск', resume: 'Возобновить запуск', stop: 'Остановить запуск',
    description: 'Core отменит ожидающие шаги и запросит остановку активного шага Pi. История запуска сохранится.',
    continue: 'Продолжить работу', confirm: 'Подтвердить остановку',
  },
  inbox: { title: 'Запросы', loading: 'Загрузка запросов…', empty: 'Нет ожидающих решений.', approve: 'Одобрить', reject: 'Отклонить' },
  questions: {
    region: 'Вопросы Pi', question: 'Вопрос Pi', answerBy: 'Ответ до', answer: 'Ответ Pi', dismiss: 'Отменить вопрос',
    send: 'Отправить ответ', openChat: 'Открыть исходный чат', loading: 'Загрузка вопросов…', empty: 'Вопросов пока нет.',
    recent: 'Показаны открытые и недавние вопросы.', invalidReply: 'Не удалось проверить ответ на вопрос Pi.',
    replyError: 'Не удалось передать решение. Проверьте состояние вопроса.',
    loadError: 'Не удалось загрузить вопросы Pi.', refreshError: 'Не удалось обновить вопросы Pi.',
    continuation: {
      start: 'Продолжить в новом чате', title: 'Продолжение в новом чате', answer: 'Ответ для нового чата',
      uncertain: 'Исход прежней доставки неизвестен. Сохранённый ответ будет отправлен в новом чате.',
      expired: 'Срок ответа в исходном чате истёк. После подтверждения будет отправлено сообщение в новом чате.',
      reuse: 'Сохранённый ответ', confirm: 'Подтвердить продолжение', verify: 'Проверить продолжение', open: 'Открыть новый чат',
      ready: 'Новый чат создан.', sending: 'Создаём чат для продолжения…', stale: 'Карточка вопроса изменилась. Откройте подтверждение заново.',
      unknown: 'Не удалось подтвердить создание нового чата. Проверьте прежний запрос.', invalid: 'Проверьте текст ответа.',
    },
    status: { pending: 'Ждёт ответа', delivering: 'Передаётся Pi', answered: 'Ответ получен Pi', cancelled: 'Вопрос отменён',
      expired: 'Срок ответа истёк', unknown: 'Исход передачи неизвестен' } satisfies Record<HumanQuestion['status'], string>,
  },
  recovery: {
    title: 'Восстановление работы', refresh: 'Обновить', refreshList: 'Обновить список восстановления', checking: 'Проверяем сохранённые исходы…',
    error: 'Не удалось загрузить список восстановления.', empty: 'Нет операций, ожидающих проверки.', truncated: 'Показана часть операций из журнала.',
    entries: 'Операции с неизвестным исходом', revert: 'Восстановление файла', workingFile: 'Рабочий файл', missing: 'Рабочий файл отсутствует по этому пути.',
    copy: 'Сохранённая копия', openProject: 'Открыть проект', unknownRun: 'Исход запуска неизвестен', openRun: 'Открыть запуск',
    unknownCheck: 'Исход проверки неизвестен', unknownStop: 'Остановка Pi не подтверждена', openChat: 'Открыть чат',
  },
  discussion: {
    title: 'Обсуждение запуска', loading: 'Загрузка обсуждения…', load: 'Загрузить обсуждение', older: 'Загрузить предыдущие сообщения',
    messages: 'Сообщения обсуждения', message: 'Сообщение для обсуждения', hint: 'Сохраняется в истории запуска.', post: 'Добавить сообщение',
    loadError: 'Не удалось загрузить обсуждение.', postError: 'Не удалось сохранить сообщение. Отправьте тот же текст ещё раз.',
  },
  rework: {
    open: 'Отправить на доработку', feedback: 'Обратная связь', updated: 'Состояние шага изменилось. Откройте актуальный запуск.', start: 'Запустить доработку',
    description: (label: string) => `Шаг «${label}» получит обратную связь в новом чате. Последующие шаги и подтверждения останутся в истории как заменённые.`,
    error: 'Не удалось отправить шаг на доработку.',
  },
  export: {
    button: 'Экспортировать JSON', saving: 'Сохраняем снимок запуска…', saved: 'Снимок сохранён в файл', cancelled: 'Экспорт отменён.',
    errors: {
      busy: 'Другой снимок запуска уже сохраняется.', unavailable: 'Не удалось получить снимок запуска.',
      invalid_snapshot: 'Не удалось проверить данные запуска.', limit: 'Снимок запуска превышает предел экспорта.',
      invalid_destination: 'Выберите допустимое имя файла .json в локальной папке.', exists: 'Файл уже существует. Выберите другое имя.',
      unsupported_filesystem: 'Выбранная папка не поддерживает атомарное создание файла. Выберите другую папку.', write_failed: 'Не удалось сохранить снимок запуска.',
    } satisfies Record<ExportError, string>,
  },
}

const en: typeof ru = {
  status: {
    queued: 'Queued', running: 'Running', waiting_approval: 'Waiting for a decision', succeeded: 'Completed', failed: 'Failed',
    cancelled: 'Stopped', interrupted: 'Outcome unknown', pausing: 'Pausing after the current step', paused: 'Paused', cancelling: 'Stopping…',
    pending: 'Waiting for a decision', approved: 'Approved', rejected: 'Rejected', skipped: 'Skipped', expired: 'Decision expired',
    accepted_partial: 'Partial result accepted',
  },
  commandError: 'Could not complete the command.', close: 'Close', cancel: 'Cancel',
  start: {
    title: 'New workflow run', project: 'Project', loading: 'Loading revisions…', empty: 'Publish a workflow before running it.',
    revision: 'Workflow revision', choose: 'Choose a published workflow', input: 'Run input',
    preparing: 'Preparing the run…', running: 'Starting the workflow…', edit: 'Change parameters', run: 'Run workflow',
    confirm: 'Confirm and run', mismatch: 'Could not verify the run configuration.', unavailable: 'Could not prepare executable checks.',
    revisionLoading: 'Loading the selected revision…', revisionUnavailable: 'Could not read the selected revision.',
  },
  parallel: {
    title: 'Parallel branches', base: 'Base commit', lane: number => `Branch ${number}`,
    worktree: number => `Worktree for branch ${number}`,
    references: 'Choose two ready worktrees from the same commit of the source project.',
    choose: 'Choose a worktree', loading: 'Loading worktrees…', unavailable: 'Could not load worktrees.',
    refresh: 'Refresh worktrees',
    empty: 'Create two worktrees from the same commit in the Projects panel, then refresh this list.',
    invalid: 'Could not verify the two branches in this revision.',
    worktreeLabel: id => `Worktree ${id}`, projectLabel: id => `Project ${id}`,
    openChat: number => `Open branch ${number} chat`, pending: 'Waiting to start', notStarted: 'Did not start',
    stop: 'Core cancels queued steps and requests the active Pi branches to stop. The run history is retained.',
  },
  review: {
    title: 'Executable checks', consent: 'Confirming allows the listed programs to run with your Windows account permissions.',
    directory: 'Working directory', expires: 'Confirm by', program: 'Program', args: 'Arguments', timeout: 'Timeout', milliseconds: 'ms',
  },
  runs: {
    title: 'Runs', workflows: 'Open workflows', new: 'New run', projectRequired: 'Open a project folder to run a workflow.',
    list: 'Run list', loading: 'Loading runs…', detail: 'Run progress', requests: 'Open requests', input: 'Run input', feedback: 'Rework feedback',
    steps: 'Run steps', approvals: 'Approval history', superseded: 'Superseded by rework', evidence: 'Evidence for the decision', empty: 'This project has no runs yet.',
  },
  step: {
    superseded: 'Superseded by rework', visit: number => `Visit ${number}`, transition: branch => `Transition ${branch}`,
    openChat: 'Open step chat', waitingForBrowser: 'Waiting for browser',
    browserHint: 'Open the Browser panel in the step chat.',
    attempts: count => `Step attempts (${count})`, attempt: number => `Attempt ${number}`,
    attemptChat: number => `Open chat for attempt ${number}`, retry: 'Retry step',
    retryDescription: label => `Step “${label}” will start a new attempt with the same input and agent revision. The earlier chat stays in history.`,
    updated: 'This step has changed. Open the latest run state.', confirmRetry: 'Confirm retry',
  },
  resultResolution: {
    original: 'Original result', corrected: 'Corrected result', correct: 'Correct result', body: 'Corrected JSON',
    correctHint: 'Enter one JSON value in the expected format. The app applies the correction to the completed attempt and keeps the original response.',
    saveCorrection: 'Save correction', accept: 'Accept partial result', confirmPartial: 'Confirm partial acceptance',
    acceptHint: 'The history retains the FAIL verdict. The run ends with a partial result and leaves the remaining steps unexecuted.',
    stale: 'This step has changed. Open the latest run state before confirming.',
    unknown: 'Could not confirm the command. Check the run status before trying again.',
    pending: 'Saving the decision…', receipt: 'Partial acceptance record', step: 'Step', turn: 'Pi turn', takenAt: 'Decision time',
  },
  execution: {
    status: { queued: 'Check queued', running: 'Check running', pass: 'Check passed', fail: 'Check failed', block: 'Launch blocked',
      unknown: 'Check outcome unknown', cancelled: 'Check cancelled' },
    reasons: {
      unavailable: 'The check runner is unavailable.', invalid_configuration: 'The executable check configuration is invalid.',
      identity_changed: 'The program or working folder changed after approval.', launch_denied: 'Windows denied the program launch.',
      cancelled_before_start: 'The cancellation arrived before launch.', timeout: 'The check timed out.',
      cancelled: 'The stop request arrived after launch.', lost: 'The connection to the check runner was lost.',
      'recovered-unknown': 'The app restarted without a confirmed result for this execution.',
      'runner-unconfirmed': 'The runner did not provide a confirmed result.', 'approval-missing': 'This program lacks launch approval.',
      'approval-invalid': 'Approval for this check is invalid in the current profile. Start a new run and approve the program.',
    },
    invalidOutput: 'Could not verify which check produced the output.', exit: code => `Exit code ${code}`, output: 'Check output',
    loading: 'Loading output…', reload: 'Load again', stdout: 'Standard output', stderr: 'Standard error', truncated: 'Output truncated.',
  },
  control: {
    region: 'Run controls', pause: 'Pause run', resume: 'Resume run', stop: 'Stop run',
    description: 'Core will cancel queued steps and request a stop for the active Pi step. The run history is preserved.',
    continue: 'Keep running', confirm: 'Confirm stop',
  },
  inbox: { title: 'Requests', loading: 'Loading requests…', empty: 'No pending decisions.', approve: 'Approve', reject: 'Reject' },
  questions: {
    region: 'Pi questions', question: 'Pi question', answerBy: 'Answer by', answer: 'Answer to Pi', dismiss: 'Dismiss question', send: 'Send answer',
    openChat: 'Open original chat', loading: 'Loading questions…', empty: 'No questions yet.', recent: 'Showing open and recent questions.',
    invalidReply: 'Could not verify the Pi question response.', replyError: 'Could not deliver the decision. Check the question status.',
    loadError: 'Could not load Pi questions.', refreshError: 'Could not refresh Pi questions.',
    continuation: {
      start: 'Continue in a new chat', title: 'Continue in a new chat', answer: 'Answer for the new chat',
      uncertain: 'The previous delivery outcome is unknown. The saved answer will be sent in a new chat.',
      expired: 'The answer deadline in the original chat expired. Confirming sends a message in a new chat.',
      reuse: 'Saved answer', confirm: 'Confirm continuation', verify: 'Check continuation', open: 'Open new chat', ready: 'New chat created.',
      sending: 'Creating a chat for the continuation…', stale: 'The question card has changed. Open the confirmation again.',
      unknown: 'Could not confirm that the new chat was created. Check the original request.', invalid: 'Check the answer text.',
    },
    status: { pending: 'Waiting for an answer', delivering: 'Sending to Pi', answered: 'Pi received the answer', cancelled: 'Question dismissed',
      expired: 'Answer deadline expired', unknown: 'Delivery outcome unknown' },
  },
  recovery: {
    title: 'Recovery', refresh: 'Refresh', refreshList: 'Refresh recovery list', checking: 'Checking recorded outcomes…', error: 'Could not load the recovery list.',
    empty: 'No operations awaiting review.', truncated: 'Showing part of the operation history.', entries: 'Operations with unknown outcomes',
    revert: 'File restore', workingFile: 'Working file', missing: 'The working file is missing at this path.', copy: 'Saved copy', openProject: 'Open project',
    unknownRun: 'Run outcome unknown', openRun: 'Open run', unknownCheck: 'Check outcome unknown', unknownStop: 'Pi has not confirmed that it stopped', openChat: 'Open chat',
  },
  discussion: {
    title: 'Run discussion', loading: 'Loading discussion…', load: 'Load discussion', older: 'Load earlier messages', messages: 'Discussion messages',
    message: 'Discussion message', hint: 'Saved in the run history.', post: 'Add message', loadError: 'Could not load the discussion.',
    postError: 'Could not save your message. Send the same text again.',
  },
  rework: {
    open: 'Send for rework', feedback: 'Feedback', updated: 'This step has changed. Open the latest run.', start: 'Start rework',
    description: label => `Step “${label}” will receive your feedback in a new chat. Later steps and approvals are marked superseded in the history.`,
    error: 'Could not start rework for this step.',
  },
  export: {
    button: 'Export JSON', saving: 'Saving the run snapshot…', saved: 'Snapshot saved to', cancelled: 'Export cancelled.',
    errors: {
      busy: 'Another run snapshot is being saved.', unavailable: 'Could not fetch the run snapshot.', invalid_snapshot: 'Could not verify the run data.',
      limit: 'The run snapshot exceeds the export limit.', invalid_destination: 'Choose a valid .json file name in a local folder.',
      exists: 'The file already exists. Choose a different name.', unsupported_filesystem: 'This folder does not support atomic file creation. Choose a different folder.',
      write_failed: 'Could not save the run snapshot.',
    },
  },
}

export const workflowRunMessages = { ru, en } satisfies Record<InterfaceLocale, typeof ru>
export const workflowDateLocale = { ru: 'ru-RU', en: 'en-US' } satisfies Record<InterfaceLocale, string>
