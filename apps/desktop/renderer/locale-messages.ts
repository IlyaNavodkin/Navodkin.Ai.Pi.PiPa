import type { InterfaceLocale } from './locale'

type Dock = 'navigation' | 'context'
type Side = 'left' | 'right'

const ru = {
  sidebar: {
    screens: { chats: 'Чаты', runs: 'Запуски', requests: 'Запросы', agents: 'Агенты', workflows: 'Схемы', usage:'Расход токенов', logs:'Журнал', settings: 'Настройки' },
    searchKinds: { project: 'Проект', conversation: 'Название чата', message: 'Сообщение', reply: 'Ответ Pi' },
    projectsAndChats: 'Проекты и чаты', projects: 'Проекты', newChat: 'Новый чат', agentChat: 'Чат с агентом',
    openFolder: 'Открыть папку', searchProjectsAndChats: 'Поиск по проектам и чатам', searchHistory: 'Поиск по истории',
    noMatches: 'Совпадений нет.', searchResults: 'Результаты поиска', projectChats: (name: string) => `Чаты проекта ${name}`,
    example: 'Пример', demoChat: 'Демо-чат', sections: 'Разделы приложения',
  },
  layout: {
    navigation: 'Навигация', context: 'Контекст', project: 'Проект', mock: 'Макет', panels: 'Боковые панели',
    agentPermissions: 'Права агента', workflowInspector: 'Инспектор схемы', projectContext: 'Контекст проекта',
    workspace: 'Рабочее пространство', localProfile: 'Локальный профиль',
    saveLayoutFailed: 'Расположение панелей не записано в профиль',
    panel: (dock: Dock): string => dock === 'navigation' ? 'Панель навигации' : 'Панель контекста',
    moved: (dock: Dock, side: Side) => `${dock === 'navigation' ? 'Панель навигации' : 'Панель контекста'} перемещена ${side === 'left' ? 'влево' : 'вправо'}.`,
    movePanel: (name: string) => `Переместить панель «${name}»`,
    moveHint: 'Перетащите на другую сторону или нажмите для переноса',
    collapse: 'Свернуть панель', collapsePanel: (name: string) => `Свернуть панель «${name}»`,
    panelWidth: (name: string, side: Side) => `Ширина панели «${name}» ${side === 'left' ? 'слева' : 'справа'}`,
    dockOn: (side: Side): string => side === 'left' ? 'Закрепить слева' : 'Закрепить справа',
  },
  theme: { group: 'Тема оформления', light: 'Светлая', dark: 'Тёмная' },
  settings: {
    title: 'Настройки', profile: 'Локальный профиль', language: 'Язык интерфейса',
    preferences: 'Язык, тема и расположение панелей сохраняются после закрытия окна.',
    saveLanguageFailed: 'Не удалось сохранить язык в профиле.',
    workspaceDiagnostics: 'Диагностика рабочего пространства', diagnostics: 'Диагностика', refresh: 'Обновить диагностику',
    coreUnavailable: 'Ядро недоступно.', reading: 'Читаем состояние рабочего пространства…',
    readFailed: 'Не удалось прочитать состояние рабочего пространства.',
    diagnosticsLabels: {
      profile: 'Профиль', schema: 'Версия схемы SQLite', projects: 'Проекты', chats: 'Чаты и чаты шагов',
      piSessions: 'Сессии Pi', activeSessions: 'Активные', idleSessions: 'В простое', closingSessions: 'Закрываются',
      turns: 'Ходы чата', ordinaryQueue: 'Обычная очередь', supplementalQueue: 'Ожидающие уточнения',
      runningTurns: 'Выполняются', unknownTurns: 'С неизвестным исходом',
      runs: 'Запуски схем', runningRuns: 'Выполняются', pausedRuns: 'Приостановлены', waitingApproval: 'Ждут подтверждения',
    },
    backup: {
      region: 'Резервное копирование профиля', heading: 'Резервная копия',
      description: 'Копия включает историю, ревизии, запуски и транскрипты Pi. Восстановление создаёт отдельный профиль.',
      create: 'Создать резервную копию', restore: 'Восстановить в новый профиль', performing: 'Выполняется операция с профилем…',
      cancelled: 'Операция отменена.', created: 'Резервная копия сохранена.', restored: 'Профиль восстановлен в новой папке.',
      openRestored: 'Открыть восстановленный профиль', unknown: 'Не удалось подтвердить результат операции с профилем.',
      restoredUnavailable: 'Восстановленный профиль недоступен.', openFailed: 'Не удалось открыть восстановленный профиль.',
    },
  },
}

export type InterfaceMessages = typeof ru

const en: InterfaceMessages = {
  sidebar: {
    screens: { chats: 'Chats', runs: 'Runs', requests: 'Requests', agents: 'Agents', workflows: 'Workflows', usage:'Usage', logs:'Logs', settings: 'Settings' },
    searchKinds: { project: 'Project', conversation: 'Chat title', message: 'Message', reply: 'Pi response' },
    projectsAndChats: 'Projects and chats', projects: 'Projects', newChat: 'New chat', agentChat: 'Chat with an agent',
    openFolder: 'Open folder', searchProjectsAndChats: 'Search projects and chats', searchHistory: 'Search history',
    noMatches: 'No matches.', searchResults: 'Search results', projectChats: name => `Chats in ${name}`,
    example: 'Example', demoChat: 'Demo chat', sections: 'Application sections',
  },
  layout: {
    navigation: 'Navigation', context: 'Context', project: 'Project', mock: 'Demo', panels: 'Side panels',
    agentPermissions: 'Agent permissions', workflowInspector: 'Workflow inspector', projectContext: 'Project context',
    workspace: 'Workspace', localProfile: 'Local profile', saveLayoutFailed: 'Could not save the panel layout to the profile',
    panel: dock => dock === 'navigation' ? 'Navigation panel' : 'Context panel',
    moved: (dock, side) => `${dock === 'navigation' ? 'Navigation' : 'Context'} panel moved to the ${side}.`,
    movePanel: name => `Move ${name} panel`, moveHint: 'Drag to the opposite side or press to move',
    collapse: 'Collapse panel', collapsePanel: name => `Collapse ${name} panel`,
    panelWidth: (name, side) => `Width of ${name} panel on the ${side}`,
    dockOn: side => `Dock on the ${side}`,
  },
  theme: { group: 'Appearance theme', light: 'Light', dark: 'Dark' },
  settings: {
    title: 'Settings', profile: 'Local profile', language: 'Interface language',
    preferences: 'Your language, theme, and panel layout are kept when you close the window.',
    saveLanguageFailed: 'Could not save the language to the profile.',
    workspaceDiagnostics: 'Workspace diagnostics', diagnostics: 'Diagnostics', refresh: 'Refresh diagnostics',
    coreUnavailable: 'Core is unavailable.', reading: 'Reading workspace status…', readFailed: 'Could not read the workspace status.',
    diagnosticsLabels: {
      profile: 'Profile', schema: 'SQLite schema version', projects: 'Projects', chats: 'Chats and workflow step chats',
      piSessions: 'Pi sessions', activeSessions: 'Active', idleSessions: 'Idle', closingSessions: 'Closing',
      turns: 'Chat turns', ordinaryQueue: 'Queued messages', supplementalQueue: 'Pending supplementary messages',
      runningTurns: 'Running', unknownTurns: 'Unknown outcome',
      runs: 'Workflow runs', runningRuns: 'Running', pausedRuns: 'Paused', waitingApproval: 'Waiting for approval',
    },
    backup: {
      region: 'Profile backup', heading: 'Backup',
      description: 'A backup includes your history, revisions, runs, and Pi transcripts. Restoring it creates a separate profile.',
      create: 'Create backup', restore: 'Restore to a new profile', performing: 'Working on the profile…',
      cancelled: 'Operation cancelled.', created: 'Backup saved.', restored: 'Profile restored to a new folder.',
      openRestored: 'Open restored profile', unknown: 'Could not confirm the outcome of the profile operation.',
      restoredUnavailable: 'The restored profile is unavailable.', openFailed: 'Could not open the restored profile.',
    },
  },
}

export const interfaceMessages = { ru, en } satisfies Record<InterfaceLocale, InterfaceMessages>
