# Архитектура
Модульный монолит TypeScript, React, Electron, SQLite. Отдельный Node Core sidecar, Electron main владеет WebContentsView, Pi — дочерний процесс Core. Не создавать Node worker на каждый чат без измеримой необходимости. Core — владелец бизнес-состояния; Electron — владелец живых webContents. Связь через закрытый IPC/локальный канал с аутентификацией.
## Модули
| Модуль | Ответственность |
|---|---|
| conversation | история, привязка агента, очередь |
| execution | turn/attempt, переходы, дедупликация |
| pi-adapter | протокол worker, correlation, transcript, capabilities, маршрутизация запросов Extension UI |
| pi-worker | собственный процесс с Pi SDK: `AgentSession`, события, применение конфигурации |
| supervisor | spawn, exit, timeout, kill tree, fencing |
| workflow | граф, активации, бюджет, scheduler |
| human | вопросы, решения, доставка |
| browser | реестр, команды, snapshots, контроль |
| terminal | Electron Main держит интерактивные сессии проекта. Нативный помощник подключает PowerShell к ConPTY |
| policy | авторизация действий и ресурсов |
| persistence | транзакции SQLite, журнал событий |
| artifacts | файлы, хэши, ссылки, лимиты |
| transport | HTTP/IPC, валидация, auth |
## Направление зависимостей
UI → transport → application services → domain; адаптеры реализуют порты domain. Scheduler использует тот же execution service, что чат. Domain не импортирует Electron, HTTP или Pi SDK. Browser tools и MCP проходят через policy; не доверять промпту.
## Структура репозитория
```text
apps/desktop/{main,preload,renderer}
packages/core/{domain,application,persistence,transport}
packages/pi-adapter
packages/browser-runtime
packages/contracts
packages/workflow
tests/{unit,integration,e2e,recovery}
docs/
```
Один workspace, один lockfile, строгий TypeScript, проверка runtime-схем. Версии Node/Electron/Playwright/Pi закрепить после compatibility spike; не использовать неподтверждённые версии из старого проекта.
## Владение данными
SQLite: команды, статусы, ревизии, решения, события. Pi transcript: модельный контекст, с явной ссылкой на активную ветку и checkpoint. Git/FS: содержимое проекта. Electron: живые вкладки. Artifact store: большие результаты. Ни один внешний эффект не считается атомарным с SQLite.

Core проверяет рабочую папку терминала перед открытием сессии. Electron Main хранит её состояние и ограниченный хвост вывода до завершения приложения. [ADR-021](../adr/ADR-021.md)
