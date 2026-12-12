import {
  describeWorkflowIssue, type Branch, type NodeKind, type ResultFormat, type WorkflowGraph, type WorkflowIssue, type WorkflowIssueCode,
} from '../../../../packages/contracts/workflow'
import type { InterfaceLocale } from '../locale'
import type { AriaLabelConfig } from '@xyflow/react'

const ruDirections: Record<string, string> = { left: 'влево', right: 'вправо', up: 'вверх', down: 'вниз' }

const ru = {
  kinds: { start: 'Старт', agent: 'Агент', check: 'Проверка', condition: 'Условие', approval: 'Подтверждение',
    fanout: 'Разветвление', join: 'Объединение', end: 'Финиш' } satisfies Record<NodeKind, string>,
  branches: { next: 'Далее', yes: 'Да', no: 'Нет', pass: 'Успех', fail: 'Ошибка', block: 'Блокировка', approve: 'Одобрено', reject: 'Отклонено',
    lane_1: 'Ветка 1', lane_2: 'Ветка 2' } satisfies Record<Branch, string>,
  formats: { text: 'Текст', json: 'JSON', verdict: 'Вердикт' } satisfies Record<ResultFormat, string>,
  unnamed: 'Без названия',
  connectErrors: { incompatible: 'Выберите совместимые выход и вход.', duplicate: 'У этого выхода уже есть связь.', cycle: 'Задайте лимит посещений для одного из узлов цикла.' },
  editor: {
    region: 'Редактор схем', unnamed: 'Схема без названия', published: 'Опубликованная ревизия', changed: 'Черновик изменён',
    savedState: 'Черновик сохранён', back: 'Вернуться к черновику', check: 'Проверить', save: 'Сохранить черновик', publish: 'Опубликовать',
    nodes: 'Узлы', edges: 'Связи', valid: 'Проверка пройдена.', saved: 'Черновик сохранён.',
    publishedNotice: (number: number) => `Опубликована ревизия v${number}.`,
    saveError: 'Не удалось сохранить схему.', revisionError: 'Не удалось загрузить ревизию.',
  },
  library: {
    region: 'Список схем', title: 'Схемы', new: 'Новая схема', refresh: 'Обновить список', draft: 'Черновик',
    revision: (number: number) => `Ревизия v${number}`, loading: 'Загрузка схем…', empty: 'Создайте схему',
    createError: 'Не удалось создать схему.', requestError: 'Команда схемы не выполнена.', readError: 'Не удалось прочитать список схем.',
  },
  canvas: {
    region: 'Холст схемы', input: 'Вход', unnamed: 'без названия',
    reviewRetry: (attempts: number) => `Доработка · до ${attempts} проверок`,
    reviewArrow: (reviewer: string, target: string) => `Доработка после FAIL. ${reviewer} → ${target}`,
    aria: {
      'controls.ariaLabel': 'Масштаб холста', 'controls.zoomIn.ariaLabel': 'Увеличить масштаб',
      'controls.zoomOut.ariaLabel': 'Уменьшить масштаб', 'controls.fitView.ariaLabel': 'Показать весь граф',
      'controls.interactive.ariaLabel': 'Переключить интерактивность', 'minimap.ariaLabel': 'Мини-карта', 'handle.ariaLabel': 'Разъём',
      'node.a11yDescription.default': 'Нажмите пробел, чтобы выбрать узел. Стрелки перемещают выбранный узел. Escape снимает выбор.',
      'node.a11yDescription.keyboardDisabled': 'Нажмите пробел, чтобы выбрать узел. Escape снимает выбор.',
      'node.a11yDescription.ariaLiveMessage': ({ direction, x, y }) => `Узел перемещён ${ruDirections[direction] ?? direction}. Позиция x: ${x}, y: ${y}.`,
      'edge.a11yDescription.default': 'Нажмите пробел, чтобы выбрать связь. Escape снимает выбор.',
    } satisfies AriaLabelConfig,
    readOnlyNode: 'Нажмите пробел, чтобы выбрать узел. Escape снимает выбор.',
  },
  inspector: {
    region: 'Инспектор схемы', node: 'Параметры узла', edge: 'Переход', workflow: 'Параметры схемы',
    nodeName: 'Название узла', workflowName: 'Название схемы', revision: 'Ревизия агента', chooseRevision: 'Выберите ревизию',
    publishAgent: 'Опубликуйте агента, чтобы выбрать его ревизию.', checkType: 'Вид проверки', dataCheck: 'По данным', executableCheck: 'Запустить программу',
    browser: 'Использовать общий браузер', browserHint: 'Шаг запустится, когда в его чате будет видна панель браузера.',
    browserAgentRequired: 'Выберите ревизию агента с доступом к общему браузеру.',
    browserParallel: 'Общий браузер шага доступен в последовательной схеме.',
    format: 'Ожидаемый формат', visits: 'Лимит посещений узла', visitsHint: 'Применяется на весь запуск. При превышении лимита запуск остановится.',
    requirePass: 'Требовать вердикт PASS', requirePassHint: 'Вердикт FAIL или BLOCK останавливает запуск. После FAIL можно явно принять частичный результат.',
    reviewReworkStep: 'Шаг доработки при FAIL', reviewRetryOff: '1 · Без автоматической доработки',
    reviewReworkHint: 'Выберите шаг здесь или перетащите наконечник обратной стрелки на его нижний разъём.',
    reviewRetryNoSource: 'Подключите подходящий предыдущий шаг агента по выходу «Далее».',
    reviewRetrySourceUnavailable: 'Ранее выбранный шаг доработки недоступен.',
    reviewRetryAttempts: 'Всего попыток проверки', reviewRetryAttemptsHint: 'В лимит входит первая проверка. При двух и более проверках схема может вернуть результат на доработку после FAIL.',
    reviewRetryVisitConflict: 'Лимит посещений каждого шага на пути доработки должен покрывать число попыток проверки.',
    noLimit: 'Без отдельного лимита', removeNode: 'Удалить узел', removeEdge: 'Удалить связь', from: 'Из узла', to: 'В узел',
    revisions: 'Опубликованные ревизии', revisionHeading: 'Ревизии', open: 'Открыть', openRevision: (number: number) => `Открыть ревизию v${number}`,
    published: 'Опубликовано', noRevisions: 'Пока без публикаций.', palette: 'Типы узлов', add: 'Добавить узел', addKind: (kind: string) => `Добавить узел ${kind}`,
    detail: { start: 'Описание', end: 'Описание', agent: 'Задача агента', check: 'Описание проверки',
      condition: 'Описание условия', approval: 'Вопрос для подтверждения', fanout: 'Описание разветвления',
      join: 'Описание объединения' } satisfies Record<NodeKind, string>,
    parallelHint: { fanout: 'Соедините каждый выход со своим узлом агента. Обе ветки должны вести к одному узлу объединения.',
      join: 'Соедините выходы двух агентов с этим узлом, а его выход с финишем.' },
    noPredicate: 'Для этой ревизии сравнение ещё не задано.', runInput: 'Входные данные запуска',
    agentOutput: (name: string) => `Ответ агента «${name}»`, sourceUnavailable: 'Ранее выбранный узел недоступен',
    source: 'Источник данных', previousResult: 'Используется последний принятый ответ выбранного шага.', comparison: 'Операция сравнения',
    contains: 'Содержит', equals: 'Совпадает целиком', expected: 'Ожидаемое значение', caseSensitive: 'Сравнение учитывает регистр.',
    executable: 'Путь к программе (.exe)', executableHint: 'Полный путь к локальному исполняемому файлу Windows.', timeout: 'Тайм-аут, мс',
    argument: (number: number) => `Аргумент ${number}`, removeArgument: (number: number) => `Удалить аргумент ${number}`,
    remove: 'Удалить', addArgument: 'Добавить аргумент', link: 'Добавить связь', output: 'Выход', nextNode: 'Следующий узел',
    chooseNode: 'Выберите узел', connect: 'Связать',
  },
}

const en: typeof ru = {
  kinds: { start: 'Start', agent: 'Agent', check: 'Check', condition: 'Condition', approval: 'Approval',
    fanout: 'Fanout', join: 'Join', end: 'End' },
  branches: { next: 'Next', yes: 'Yes', no: 'No', pass: 'Pass', fail: 'Fail', block: 'Blocked', approve: 'Approved', reject: 'Rejected',
    lane_1: 'Branch 1', lane_2: 'Branch 2' },
  formats: { text: 'Text', json: 'JSON', verdict: 'Verdict' },
  unnamed: 'Untitled',
  connectErrors: { incompatible: 'Choose a compatible output and input.', duplicate: 'This output already has a connection.', cycle: 'Set a visit limit on one of the nodes in the cycle.' },
  editor: {
    region: 'Workflow editor', unnamed: 'Untitled workflow', published: 'Published revision', changed: 'Draft changed', savedState: 'Draft saved',
    back: 'Return to draft', check: 'Validate', save: 'Save draft', publish: 'Publish', nodes: 'Nodes', edges: 'Connections',
    valid: 'Validation passed.', saved: 'Draft saved.', publishedNotice: number => `Revision v${number} published.`,
    saveError: 'Could not save the workflow.', revisionError: 'Could not load the revision.',
  },
  library: {
    region: 'Workflow list', title: 'Workflows', new: 'New workflow', refresh: 'Refresh list', draft: 'Draft',
    revision: number => `Revision v${number}`, loading: 'Loading workflows…', empty: 'Create a workflow',
    createError: 'Could not create the workflow.', requestError: 'Could not complete the workflow command.', readError: 'Could not load workflows.',
  },
  canvas: {
    region: 'Workflow canvas', input: 'Input', unnamed: 'untitled',
    reviewRetry: attempts => `Rework · up to ${attempts} reviews`,
    reviewArrow: (reviewer, target) => `Rework after FAIL. ${reviewer} → ${target}`,
    aria: {
      'controls.ariaLabel': 'Canvas zoom', 'controls.zoomIn.ariaLabel': 'Zoom in', 'controls.zoomOut.ariaLabel': 'Zoom out',
      'controls.fitView.ariaLabel': 'Fit the whole graph', 'controls.interactive.ariaLabel': 'Toggle editing',
      'minimap.ariaLabel': 'Mini map', 'handle.ariaLabel': 'Connection point',
      'node.a11yDescription.default': 'Press Space to select a node. Use the arrow keys to move it. Press Escape to clear the selection.',
      'node.a11yDescription.keyboardDisabled': 'Press Space to select a node. Press Escape to clear the selection.',
      'node.a11yDescription.ariaLiveMessage': ({ direction, x, y }) => `Moved the node ${direction} to x: ${x}, y: ${y}.`,
      'edge.a11yDescription.default': 'Press Space to select a connection. Press Escape to clear the selection.',
    },
    readOnlyNode: 'Press Space to select a node. Press Escape to clear the selection.',
  },
  inspector: {
    region: 'Workflow inspector', node: 'Node settings', edge: 'Transition', workflow: 'Workflow settings',
    nodeName: 'Node name', workflowName: 'Workflow name', revision: 'Agent revision', chooseRevision: 'Choose a revision',
    publishAgent: 'Publish an agent to choose its revision.', checkType: 'Check type', dataCheck: 'Compare data', executableCheck: 'Run a program',
    browser: 'Use shared browser', browserHint: 'The step starts when the Browser panel is visible in its chat.',
    browserAgentRequired: 'Choose an agent revision with access to the shared browser.',
    browserParallel: 'A step can use the shared browser in a serial workflow.',
    format: 'Expected format', visits: 'Node visit limit', visitsHint: 'Applies to the entire run. The run stops if it exceeds the limit.',
    requirePass: 'Require a PASS verdict', requirePassHint: 'A FAIL or BLOCK verdict stops the run. After FAIL, you can explicitly accept a partial result.',
    reviewReworkStep: 'Rework step after FAIL', reviewRetryOff: '1 · No automatic rework',
    reviewReworkHint: 'Choose a step here or drag the arrowhead to its bottom handle.',
    reviewRetryNoSource: 'Connect an eligible preceding agent step using its Next output.',
    reviewRetrySourceUnavailable: 'The previously selected rework step is unavailable.',
    reviewRetryAttempts: 'Total review attempts', reviewRetryAttemptsHint: 'Includes the first review. Two or more attempts let the workflow return the result for rework after FAIL.',
    reviewRetryVisitConflict: 'Set the visit limit for each step on the rework path high enough for all review attempts.',
    noLimit: 'No individual limit', removeNode: 'Delete node', removeEdge: 'Delete connection', from: 'From node', to: 'To node',
    revisions: 'Published revisions', revisionHeading: 'Revisions', open: 'Open', openRevision: number => `Open revision v${number}`,
    published: 'Published', noRevisions: 'No published revisions yet.', palette: 'Node types', add: 'Add node', addKind: kind => `Add node ${kind}`,
    detail: { start: 'Description', end: 'Description', agent: 'Agent task', check: 'Check description', condition: 'Condition description',
      approval: 'Approval question', fanout: 'Fanout description', join: 'Join description' },
    parallelHint: { fanout: 'Connect each output to its own agent node. Both branches must lead to the same Join node.',
      join: 'Connect both agent outputs to this node, then connect its output to End.' },
    noPredicate: 'This revision has no comparison configured.', runInput: 'Run input',
    agentOutput: name => `Agent response from “${name}”`, sourceUnavailable: 'The previously selected node is unavailable',
    source: 'Data source', previousResult: 'Uses the latest accepted response from the chosen step.', comparison: 'Comparison operator',
    contains: 'Contains', equals: 'Equals', expected: 'Expected value', caseSensitive: 'Comparison is case sensitive.',
    executable: 'Program path (.exe)', executableHint: 'Absolute path to a local Windows executable.', timeout: 'Timeout (ms)',
    argument: number => `Argument ${number}`, removeArgument: number => `Remove argument ${number}`, remove: 'Remove',
    addArgument: 'Add argument', link: 'Add connection', output: 'Output', nextNode: 'Next node', chooseNode: 'Choose a node', connect: 'Connect',
  },
}

export const workflowEditorMessages = { ru, en } satisfies Record<InterfaceLocale, typeof ru>

const englishIssues = {
  missing_name: () => 'Enter a workflow name.',
  missing_start: () => 'Add a Start node.',
  multiple_starts: () => 'The workflow must have exactly one Start node.',
  missing_end: () => 'Add an End node.',
  duplicate_node_id: label => `Node “${label}” has a duplicate identifier.`,
  duplicate_edge_id: (_label, edge) => `Connection “${edge}” has a duplicate identifier.`,
  invalid_edge: (_label, edge) => `Check the input and output of connection “${edge}”.`,
  duplicate_branch: label => `Node “${label}” has two connections from one output.`,
  cycle: label => `The connection from “${label}” creates an unbounded cycle.`,
  missing_label: label => `Enter a name for node “${label}”.`,
  unreachable: label => `The Start node cannot reach “${label}”.`,
  no_end_path: label => `There is no path from “${label}” to an End node.`,
  missing_agent_revision: label => `Choose a published revision for node “${label}”.`,
  missing_previous_agent: label => `Connect only agent steps to “${label}” or disable previous output.`,
  missing_detail: label => `Complete the settings for node “${label}”.`,
  missing_predicate: label => `Configure the comparison in node “${label}”.`,
  invalid_predicate_source: label => `Choose an earlier agent’s result for node “${label}”.`,
  empty_contains_value: label => `Enter text to search for in node “${label}”.`,
  invalid_executable_check: label => `Enter an absolute local .exe path and valid arguments in node “${label}”.`,
  invalid_review_retry: label => `Connect the rework target to “${label}” through a single chain of agent steps. Set visit limits that allow every review attempt.`,
  invalid_workflow_browser: () => en.inspector.browserParallel,
  invalid_parallel_block: () => 'Connect Fanout to two distinct Agent nodes, both to the same Join, and Join to End.',
  missing_branch: (label, _, branch) => `Connect output “${branch}” of node “${label}”.`,
} satisfies Record<WorkflowIssueCode, (label: string, edge: string, branch: string) => string>

export type EditorIssue = WorkflowIssue | { code: 'incompatible_agent_tools'; nodeId: string; edgeId?: never; message: string }

export function formatWorkflowIssue(issue: EditorIssue, graph: WorkflowGraph, locale: InterfaceLocale): string {
  if (issue.code === 'incompatible_agent_tools') {
    const name = graph.nodes.find(n => n.id === issue.nodeId)?.label.trim() || issue.nodeId
    return locale === 'ru' ? `«${name}». ${issue.message}` : `“${name}”. ${issue.message}`
  }
  if (locale === 'ru') return describeWorkflowIssue(issue, graph)
  const label = graph.nodes.find(node => node.id === issue.nodeId)?.label.trim() || issue.nodeId || en.unnamed
  const branch = issue.branch ? en.branches[issue.branch] : en.unnamed
  return englishIssues[issue.code](label, issue.edgeId ?? en.unnamed, branch)
}
