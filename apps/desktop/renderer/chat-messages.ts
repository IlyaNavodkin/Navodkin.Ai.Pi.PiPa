import type { PI_THINKING_LEVELS, TurnInputMode, TurnStatus } from '../../../packages/contracts'
import type { BrowserInputOutcome } from '../../../packages/contracts/browser'
import type { InterfaceLocale } from './locale'

const ru = {
  title: 'Рабочая область',
  mode: { label: 'Доступ Pi в чате', work: 'Work', ask: 'Ask',
    agentHints: {
      work: 'Pi использует инструменты, разрешённые в выбранной ревизии агента.',
      ask: 'Агент может читать и искать текст в проекте и задавать вопросы в пределах своих разрешений.',
    },
    chatHints: {
      work: 'В Windows Pi может менять файлы, запускать PowerShell, управлять браузером, вызывать разрешённые MCP, задавать вопросы и делегировать задачи.',
      ask: 'Pi может читать и искать текст в проекте, а в Windows — задавать вам вопросы.',
    },
    askLimits: 'Изменения файлов, команды, браузер, MCP и делегирование отключены.',
    saving: 'Меняем режим…', busy: 'Режим можно изменить, когда чат свободен.', failed: 'Не удалось изменить режим.',
    turn: (mode: string) => `Режим этого хода: ${mode}`,
    changed: (from: string, to: string) => `Смена режима: ${from} → ${to}`, inherited: 'из исходного чата' },
  agentRevision: 'Ревизия агента чата',
  pinnedRevision: 'Закреплённая ревизия агента',
  question: 'Ответить на вопрос Pi',
  questions: 'Вопросы Pi',
  openModelSettings: 'Модель и рассуждение',
  requiresCompletedTurn: 'Сначала завершите хотя бы один ход в этом чате.',
  coreUnavailable: 'Ядро недоступно',
  ready: 'Готово',
  history: 'История чата',
  workspaceLoading: 'Загрузка рабочей области…',
  workspaceUnavailable: 'Рабочая область недоступна',
  emptyChat: 'Напишите Pi',
  emptyProject: 'Создайте чат',
  openProject: 'Откройте папку проекта',
  projectContext: 'Pi получает контекст из выбранной папки проекта.',
  newChatHint: 'Нажмите «Новый чат» в панели проектов.',
  openProjectHint: 'Выберите папку в панели проектов, чтобы начать чат с Pi.',
  reconnect: 'Повторить подключение',
  managedChat: 'Чат шага доступен для просмотра. Работой управляет запуск схемы.',
  workflowBrowserHint: 'Для работы шага нужна видимая панель «Браузер».',
  openWorkflowBrowser: 'Открыть панель браузера',
  subagentChat: 'Чат субагента',
  subagentReadOnly: 'Дочерний чат доступен для чтения.',
  emptySubagentChat: 'История субагента пока пуста',
  status: {
    queued: 'В очереди', running: 'Выполняется', cancelling: 'Остановка…', cancelled: 'Остановлено',
    succeeded: 'Завершено', failed: 'Ошибка', interrupted: 'Прервано',
  } satisfies Record<TurnStatus, string>,
  fork: {
    create: 'Создать ветку', verify: 'Проверить создание ветки', open: 'Открыть созданную ветку',
    hint: 'Открыть отдельную ветку с текущей историей чата.', pending: 'Создаём ветку…',
    loading: 'Загружаем историю ветки…', created: 'Ветка создана.', ready: 'Ветка создана. Её можно открыть.',
  },
  compact: {
    open: 'Сжать контекст', title: 'Сжатие контекста', confirmation: 'Подтверждение сжатия контекста',
    description: 'Pi использует модель, чтобы кратко пересказать контекст текущего чата для следующих ответов. Сообщения в истории сохраняются.',
    cancel: 'Отмена', start: 'Сжать контекст сейчас', error: 'Не удалось запросить сжатие контекста.',
    status: {
      queued: 'Ожидает запуска', running: 'Pi сжимает контекст…', cancelling: 'Завершение…',
      cancelled: 'Сжимать нечего', succeeded: 'Контекст сжат', failed: 'Не удалось сжать контекст', interrupted: 'Исход сжатия неизвестен',
    } satisfies Record<TurnStatus, string>,
  },
  composer: {
    region: 'Отправка сообщения', message: 'Сообщение для Pi', sendMode: 'Режим отправки', send: 'Отправить',
    stop: 'Остановить', dequeue: 'Убрать из очереди',
    runtimeBlocked: 'Остановка предыдущего процесса Pi не подтверждена. Чтобы продолжить, откройте новый чат.',
    interrupted: 'Выполнение прервано. Чтобы продолжить работу, откройте новый чат.',
    modes: { queue: 'В очередь', steer: 'Уточнить сейчас', follow_up: 'После текущей работы' } satisfies Record<'queue' | TurnInputMode, string>,
  },
  user: 'Вы',
  supplemental: {
    title: { steer: 'Вы · Уточнение', follow_up: 'Вы · После текущей работы' } satisfies Record<TurnInputMode, string>,
    status: {
      queued: 'Ожидает передачи Pi', running: 'Передаётся Pi', cancelling: 'Отмена…', cancelled: 'Передача отменена',
      succeeded: 'Передано Pi', failed: 'Ошибка передачи Pi', interrupted: 'Исход передачи неизвестен',
    } satisfies Record<TurnStatus, string>,
  },
  attachments: {
    annotationsRegion: 'Аннотации вкладки', annotation: 'Аннотация браузера', removeAnnotation: 'Удалить аннотацию',
    filesRegion: 'Вложения из проекта', file: 'Вложение файла', removeFile: 'Удалить файл из сообщения',
  },
  activity: {
    region: 'Активность Pi', thinking: 'Рассуждение Pi', tools: 'Инструменты Pi',
    done: 'Готово', failed: 'Ошибка', working: 'В работе', unknown: 'Исход неизвестен',
    browser: {
      applied: 'Применено', rejected: 'Отклонено', stale_ref: 'Ссылка устарела', unknown: 'Исход неизвестен',
    } satisfies Record<BrowserInputOutcome, string>,
    tokens: (input: number, output: number) => `Токены · ввод ${input} · вывод ${output}`,
    cacheRead: (count: number) => `из кэша ${count}`, cacheWrite: (count: number) => `запись в кэш ${count}`,
  },
  settings: {
    form: 'Настройки модели чата', saved: 'Сохранено', applied: 'Последнее подтверждение Pi', checking: 'Ожидает проверки Pi',
    pending: 'Ожидает применения перед следующим запросом Pi.', model: 'Модель чата', thinking: 'Глубина рассуждения чата',
    chooseModel: 'Выберите модель', defaultModel: 'Модель по умолчанию', modelUnavailable: 'недоступна', levelUnavailable: 'недоступно',
    loading: 'Загружаем доступные модели Pi…', noModels: 'Pi пока не вернул список доступных моделей.',
    busy: 'Сохранение доступно после завершения работы чата.', refresh: 'Обновить модели',
    saving: 'Сохранение…', save: 'Сохранить настройки чата', error: 'Не удалось сохранить настройки чата.',
    restoreConfirmed: 'Вернуть проверенные настройки', retryConfiguration: 'Повторить проверку', queuePaused: 'Очередь приостановлена',
    configurationState: {
      applying: 'Pi проверяет новые настройки.',
      recovering: 'Предыдущий процесс не подтвердил изменения. Новый процесс проверит настройки перед следующим запросом.',
      rejected: 'Pi отклонил изменение. Очередь приостановлена: выберите другие настройки или повторите проверку.',
      recovery_failed: 'Новый процесс не подтвердил настройки Pi. Очередь приостановлена: измените настройки или повторите проверку.',
    },
    levels: {
      default: 'По умолчанию', off: 'Выключено', minimal: 'Минимальный', low: 'Низкий', medium: 'Средний',
      high: 'Высокий', xhigh: 'Очень высокий', max: 'Максимальный',
    } satisfies Record<'default' | typeof PI_THINKING_LEVELS[number], string>,
  },
  picker: {
    title: 'Новый чат с агентом', close: 'Закрыть', loading: 'Загрузка опубликованных ревизий…',
    empty: 'Опубликуйте первую ревизию в каталоге агентов.', revision: 'Ревизия для чата', chooseRevision: 'Выберите опубликованную ревизию',
    description: 'Новые публикации не меняют этот чат. Выбрать другую версию или вернуться к Pi можно у поля сообщения.',
    openCatalog: 'Открыть каталог', create: 'Создать чат',
  },
}

const en: typeof ru = {
  mode: { label: 'Pi access in this chat', work: 'Work', ask: 'Ask',
    agentHints: {
      work: 'Pi uses the tools allowed by the selected agent revision.',
      ask: 'The agent can read and search project text and ask questions within its permissions.',
    },
    chatHints: {
      work: 'On Windows, Pi can edit files, run PowerShell, control the browser, call approved MCP tools, ask questions and delegate tasks.',
      ask: 'Pi can read and search project text. On Windows, it can also ask you questions.',
    },
    askLimits: 'File changes, commands, browser control, MCP and delegation are disabled.',
    saving: 'Changing mode…', busy: 'You can switch modes when the chat is idle.', failed: 'Could not change mode.',
    turn: (mode: string) => `Mode for this turn: ${mode}`,
    changed: (from: string, to: string) => `Mode changed: ${from} → ${to}`, inherited: 'from the source chat' },
  title: 'Workspace', agentRevision: 'Chat agent revision', pinnedRevision: 'Pinned agent revision',
  question: 'Answer Pi’s question', questions: 'Pi questions', openModelSettings: 'Model and reasoning',
  requiresCompletedTurn: 'Complete at least one turn in this chat first.', coreUnavailable: 'Core unavailable', ready: 'Ready',
  history: 'Chat history', workspaceLoading: 'Loading workspace…', workspaceUnavailable: 'Workspace unavailable',
  emptyChat: 'Message Pi', emptyProject: 'Create a chat', openProject: 'Open a project folder',
  projectContext: 'Pi uses the selected project folder for context.', newChatHint: 'Select New chat in the Projects panel.',
  openProjectHint: 'Choose a project folder in the Projects panel to start a chat with Pi.', reconnect: 'Reconnect',
  managedChat: 'This step chat is read-only. The workflow run manages it.',
  workflowBrowserHint: 'This step needs the Browser panel to be visible.',
  openWorkflowBrowser: 'Open Browser panel',
  subagentChat: 'Subagent chat',
  subagentReadOnly: 'This child chat is read-only.',
  emptySubagentChat: 'The subagent has no messages yet',
  status: {
    queued: 'Queued', running: 'Running', cancelling: 'Stopping…', cancelled: 'Stopped',
    succeeded: 'Completed', failed: 'Failed', interrupted: 'Interrupted',
  },
  fork: {
    create: 'Create branch', verify: 'Check branch creation', open: 'Open created branch',
    hint: 'Open a separate branch with the current chat history.', pending: 'Creating a branch…',
    loading: 'Loading branch history…', created: 'Branch created.', ready: 'Branch created and ready to open.',
  },
  compact: {
    open: 'Compact context', title: 'Context compaction', confirmation: 'Confirm context compaction',
    description: 'Pi uses the model to summarize this chat’s context for future replies. Chat history keeps the original messages.',
    cancel: 'Cancel', start: 'Compact context now', error: 'Could not request context compaction.',
    status: {
      queued: 'Waiting to start', running: 'Pi is compacting context…', cancelling: 'Finishing…',
      cancelled: 'Nothing to compact', succeeded: 'Context compacted', failed: 'Could not compact context', interrupted: 'Compaction outcome unknown',
    },
  },
  composer: {
    region: 'Send a message', message: 'Message to Pi', sendMode: 'Send mode', send: 'Send', stop: 'Stop', dequeue: 'Remove from queue',
    runtimeBlocked: 'Pi’s previous process may still be running. Open a new chat to continue.',
    interrupted: 'The current run was interrupted. Open a new chat to continue.',
    modes: { queue: 'Queue', steer: 'Clarify now', follow_up: 'After current work' },
  },
  user: 'You',
  supplemental: {
    title: { steer: 'You · Clarification', follow_up: 'You · After current work' },
    status: {
      queued: 'Waiting to send to Pi', running: 'Sending to Pi', cancelling: 'Cancelling…', cancelled: 'Delivery cancelled',
      succeeded: 'Delivered to Pi', failed: 'Could not deliver to Pi', interrupted: 'Delivery outcome unknown',
    },
  },
  attachments: {
    annotationsRegion: 'Tab annotations', annotation: 'Browser annotation', removeAnnotation: 'Remove annotation',
    filesRegion: 'Project file attachments', file: 'File attachment', removeFile: 'Remove file from message',
  },
  activity: {
    region: 'Pi activity', thinking: 'Pi reasoning', tools: 'Pi tools', done: 'Done', failed: 'Failed', working: 'In progress', unknown: 'Outcome unknown',
    browser: { applied: 'Applied', rejected: 'Rejected', stale_ref: 'Reference expired', unknown: 'Outcome unknown' },
    tokens: (input, output) => `Tokens · input ${input} · output ${output}`,
    cacheRead: count => `cache read ${count}`, cacheWrite: count => `cache write ${count}`,
  },
  settings: {
    form: 'Chat model settings', saved: 'Saved', applied: 'Last confirmed by Pi', checking: 'Waiting for Pi to verify',
    pending: 'Will apply before the next Pi request.', model: 'Chat model', thinking: 'Chat reasoning level', chooseModel: 'Choose a model',
    defaultModel: 'Default model', modelUnavailable: 'unavailable', levelUnavailable: 'unavailable',
    loading: 'Loading available Pi models…', noModels: 'Pi has not returned a list of available models.',
    busy: 'You can save settings when the chat is idle.', refresh: 'Refresh models',
    saving: 'Saving…', save: 'Save chat settings', error: 'Could not save chat settings.',
    restoreConfirmed: 'Restore confirmed settings', retryConfiguration: 'Retry verification', queuePaused: 'Queue paused',
    configurationState: {
      applying: 'Pi is checking the new settings.',
      recovering: 'The previous process did not confirm the changes. A new process will verify settings before the next request.',
      rejected: 'Pi declined the change. The queue is paused: choose different settings or retry verification.',
      recovery_failed: 'The new process did not confirm Pi’s settings. The queue is paused: choose different settings or retry verification.',
    },
    levels: { default: 'Default', off: 'Off', minimal: 'Minimal', low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Very high', max: 'Maximum' },
  },
  picker: {
    title: 'New chat with an agent', close: 'Close', loading: 'Loading published revisions…',
    empty: 'Publish an agent revision in the catalog first.', revision: 'Revision for this chat', chooseRevision: 'Choose a published revision',
    description: 'Publishing a revision leaves this chat unchanged. Switch versions or return to Pi beside the message box.',
    openCatalog: 'Open agent catalog', create: 'Create chat',
  },
}

export const chatMessages = { ru, en } satisfies Record<InterfaceLocale, typeof ru>
export type ChatMessages = typeof ru
