# Данные и API
## Логическая модель
| Таблица | Ключевые поля |
|---|---|
| projects | id, root, title |
| conversations | id, project_id, agent_revision_id, mode, mode_version, config, applied_config |
| chat_groups / chat_group_placements | id, project_id, name, version / conversation_id, group_id, version |
| agent_definitions/revisions | id, draft_version / immutable config_hash |
| sessions | id, conversation_id, transcript_ref, checkpoint |
| turns | id, conversation_id, status, mode, history_seq |
| attempts | id, turn_id или activation_id, epoch, state, next_attempt_at |
| commands | id, scope, request_id, payload_hash, state |
| events | seq, turn_id или conversation_id, type, data |
| workflow_definitions/revisions | draft_version, graph_hash |
| runs | revision_id, desired_state, observed_state, outcome |
| activations | run_id, node_id, visit_no, state, output_ref |
| human_requests/decisions | scope, version, status, delivery_status, evidence_hash |
| browser_sessions/tabs | project_id, profile_id, generation, document_id |
| artifacts | id, sha256, size, mime, storage_ref |
## Инварианты
FK и CHECK constraints; UNIQUE(scope,request_id), UNIQUE(event_id), один активный turn на conversation через partial unique index. Один активный исполнитель на attempt. SQLite WAL, foreign_keys=ON, короткие транзакции, миграции с backup. Один writer; тяжёлые Git/FS операции асинхронно. Не хранить retry timestamp в error.
## API (предлагаемый)
POST /v1/conversations; POST /v1/conversations/:id/messages; POST /v1/turns/:id/abort; PATCH /v1/conversations/:id/config; POST /v1/conversations/:id/fork; POST /v1/runs; POST /v1/runs/:id/actions; POST /v1/human-requests/:id/decision; POST /v1/browser/actions; GET /v1/events?after=seq; GET /v1/snapshot.
Mutations: requestId обязателен, expectedVersion для конфликтующих изменений. 202 для принятой асинхронной команды; 409 для конфликта/устаревшей версии; 422 для семантической ошибки. Повтор идентичного requestId возвращает исходный commandId.
## SSE
Рабочий Electron подписывается на события приватного IPC перед чтением снимка. Renderer сохраняет новые события по `seq` и объединяет их со снимком по watermark. После перезагрузки окна Core продолжает существующий ход. Курсорная SSE-схема ниже относится к предлагаемому внешнему API.

`conversation.mode` принимает `expectedVersion` и фиксирует новый режим вместе с записью `conversation.mode_changed`. Снимок возвращает эти записи в `modeChanges`. История объединяет их с действительно начатыми ходами по общей последовательности: `historySeq` хранит положение начала хода, а `mode` — тогдашний режим. У старых ходов без надёжной отметки режим остаётся неизвестным; новые уточнения наследуют режим исходного хода. Скопированные при ветвлении события имеют признак `inherited`.

События фиксируются вместе с состоянием. Replay/live без окна потери: подписаться на уведомления, затем читать durable log по курсору до исчерпания; уведомления только wakeup, периодический catch-up. UI дедуплицирует seq/eventId. При истёкшем курсоре — snapshot с watermark и повторная подписка. Ограничить буфер медленного клиента, отключить и дать reconnect. Глобальный seq не обязан быть непрерывным в фильтрованной ленте.
## Файлы
Atomic rename для artifact, hash и size, reconciliation orphan files после crash. Секреты отдельно от БД и логов. Backup включает SQLite согласованным способом, transcript и artifacts; browser cookies не экспортировать по умолчанию.

Восстановление рабочего файла из индекса Git начинается с `project.revert.preview` для одного отслеживаемого текстового UTF-8 файла. `project.revert.apply` требует тот же проект, идентификатор предпросмотра и уникальный `requestId`. При подтверждении Core заново сверяет рабочие байты и индекс, записывает намерение и сохраняет старую рабочую версию в копии восстановления рядом с файлом. Операция публикует сверенные байты индекса. Повтор возвращает записанный исход. После прерывания неопределённые операции требуют сверки сохранённой копии и рабочего файла.

`recovery.list` читает ограниченную выборку из журналов и списков прерванных запусков и заблокированных чатов. Путь к сохранённой копии показывается относительно проекта, если файл совпадает с записанным хэшем. Запрос оставляет состояние операций без изменений.

Сохранение артефакта начинается с предпросмотра обычного файла внутри проекта. Core проверяет SHA-256 выбранной версии и публикует точные байты в хранилище профиля под именем хэша. Запись SQLite содержит размеры, MIME, исходный относительный путь и при наличии идентификаторы запуска, шага и хода. Путь задаёт пользователь. Экспорт использует подтверждённые байты и новое имя файла. JSON-снимок запуска включает метаданные без содержимого.

Резервный комплект создаётся из свободного профиля. Core завершает неактивные процессы Pi, временно удерживает изменения и сохраняет согласованную SQLite, транскрипты зарегистрированных чатов и зарегистрированные байты артефактов. Папка резервной копии содержит манифест с размером и SHA-256 каждого файла. При восстановлении приложение сверяет состав, контрольные суммы, журнал артефактов и целостность SQLite, затем открывает новый профиль по явному действию пользователя. Настройки провайдеров Pi, browser cookies и ключи подтверждения действий хранятся отдельно.
