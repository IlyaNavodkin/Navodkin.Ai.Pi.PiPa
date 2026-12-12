import type { ResultFormat } from '../contracts/workflow';
import { MAX_WORKFLOW_RESULT_LENGTH, type WorkflowJsonValue, type WorkflowReviewResult, type WorkflowStructuredResult } from '../contracts/workflow-run';

export { MAX_WORKFLOW_RESULT_LENGTH } from '../contracts/workflow-run';
const MAX_JSON_DEPTH = 32;
const MAX_JSON_VALUES = 4096;
const TEXT_ERROR = 'Агент не вернул текст допустимого размера.';
const JSON_ERROR = 'Агент должен вернуть одно корректное JSON-значение допустимого размера.';
const VERDICT_ERROR = 'Ответ агента не соответствует формату вердикта PASS, FAIL или BLOCK.';

type Validation = { ok: true; result?: WorkflowStructuredResult } | { ok: false; error: string };

export function workflowResultInstructions(format: ResultFormat | undefined): string {
  if (!format || format === 'text') return '';
  const json = '\n\nВерни ровно одно JSON-значение без Markdown, пояснений или текста до и после.';
  if (format === 'json') return json;
  return json + ' Вердикт должен быть объектом с четырьмя ключами verdict, summary, findings и artifacts. ' +
    'Для verdict выбери PASS, FAIL или BLOCK. summary должна быть непустой строкой. ' +
    'findings должен быть массивом объектов с обязательными severity и description. ' +
    'Для severity выбери critical, high, medium или low, а для description используй непустую строку. ' +
    'Допустимы необязательные file как непустая строка и line как целое число от 1. ' +
    'artifacts должен быть массивом непустых строк. Дополнительные поля не допускаются.';
}

function boundedJsonValue(value: unknown, remaining: { count: number }, depth = 0): value is WorkflowJsonValue {
  if (depth > MAX_JSON_DEPTH || --remaining.count < 0) return false;
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value) && (!Number.isInteger(value) || Number.isSafeInteger(value));
  return typeof value === 'object' && Object.values(value).every(item => boundedJsonValue(item, remaining, depth + 1));
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function nonempty(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function reviewFinding(value: unknown): boolean {
  if (!record(value) || Object.keys(value).some(key => key !== 'severity' && key !== 'description' && key !== 'file' && key !== 'line')) return false;
  const { severity, description, file, line } = value;
  return (severity === 'critical' || severity === 'high' || severity === 'medium' || severity === 'low') &&
    nonempty(description) && (file === undefined || nonempty(file)) &&
    (line === undefined || (typeof line === 'number' && Number.isSafeInteger(line) && line >= 1));
}

// Matches schemas/review-result.schema.json after the common JSON size and numeric bounds.
function reviewResult(value: unknown): value is WorkflowReviewResult {
  if (!record(value) || Object.keys(value).length !== 4 ||
      !['verdict', 'summary', 'findings', 'artifacts'].every(key => Object.hasOwn(value, key))) return false;
  const { verdict, summary, findings, artifacts } = value;
  return (verdict === 'PASS' || verdict === 'FAIL' || verdict === 'BLOCK') && nonempty(summary) &&
    Array.isArray(findings) && findings.every(reviewFinding) && Array.isArray(artifacts) && artifacts.every(nonempty);
}

export function validateWorkflowAgentResult(format: ResultFormat, text: string): Validation {
  if (format === 'text') {
    return text.length <= MAX_WORKFLOW_RESULT_LENGTH && text.trim().length > 0 ? { ok: true } : { ok: false, error: TEXT_ERROR };
  }
  if (text.length > MAX_WORKFLOW_RESULT_LENGTH) return { ok: false, error: JSON_ERROR };
  let value: unknown;
  try { value = JSON.parse(text); }
  catch { return { ok: false, error: JSON_ERROR }; }
  if (!boundedJsonValue(value, { count: MAX_JSON_VALUES })) return { ok: false, error: JSON_ERROR };
  if (format === 'json') return { ok: true, result: { format, value } };
  if (reviewResult(value)) return { ok: true, result: { format, value } };
  return { ok: false, error: VERDICT_ERROR };
}
