export const ASK_HUMAN_CAPABILITY = 'ask_human';
export const MAX_HUMAN_QUESTION_LENGTH = 800;
export const MAX_HUMAN_ANSWER_LENGTH = 2048;
export const MAX_HUMAN_QUESTION_WAIT_MS = 90_000;
export const MAX_HUMAN_TOOL_CALL_ID_LENGTH = 256;

export type HumanQuestionDecision = { kind: 'answer'; text: string } | { kind: 'cancel' };
export type HumanQuestionStatus = 'pending' | 'delivering' | 'answered' | 'cancelled' | 'expired' | 'unknown';

export interface HumanQuestion {
  id: string;
  projectId: string;
  conversationId: string;
  turnId: string;
  question: string;
  choices?: string[];
  version: number;
  status: HumanQuestionStatus;
  createdAt: string;
  expiresAt: string;
  decision?: HumanQuestionDecision;
  canContinue?: true;
  continuation?: { conversationId: string; turnId: string };
}

export type HumanQuestionsRequest =
  | { type: 'human.questions.list'; projectId?: string; conversationId?: string }
  | { type: 'human.question.decide'; questionId: string; conversationId: string; expectedVersion: number; requestId: string; decision: HumanQuestionDecision }
  | { type: 'human.question.continue'; questionId: string; conversationId: string; expectedVersion: number; requestId: string; answer?: string };

export type HumanQuestionsResult =
  | { kind: 'human_questions'; questions: HumanQuestion[]; truncated: boolean }
  | { kind: 'human_question'; question: HumanQuestion };

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

function isId(value: unknown): value is string { return typeof value === 'string' && uuid.test(value); }

function isText(value: unknown, limit: number): value is string {
  return typeof value === 'string' && value.length <= limit && value.trim().length > 0 && !/[\0-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value);
}

export function isHumanQuestionText(value: unknown): value is string { return isText(value, MAX_HUMAN_QUESTION_LENGTH); }

export function isHumanChoices(value: unknown): value is string[] {
  return Array.isArray(value) && value.length === 3 && value.every(item => isText(item, 160)) &&
    new Set(value.map(item => item.trim().toLowerCase())).size === 3;
}

export function isHumanQuestionDecision(value: unknown): value is HumanQuestionDecision {
  if (!value || typeof value !== 'object' || Array.isArray(value) || !('kind' in value)) return false;
  if (value.kind === 'cancel') return Object.keys(value).length === 1;
  return value.kind === 'answer' && 'text' in value && Object.keys(value).length === 2 && isText(value.text, MAX_HUMAN_ANSWER_LENGTH);
}

export function isHumanQuestionsRequest(value: unknown): value is HumanQuestionsRequest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const { type, projectId, conversationId, questionId, expectedVersion, requestId, decision, answer } = value as Record<string, unknown>;
  if (type === 'human.questions.list') return (projectId === undefined || isId(projectId)) &&
    (conversationId === undefined || isId(conversationId));
  if (!isId(questionId) || !isId(conversationId) || !isId(requestId) || typeof expectedVersion !== 'number' ||
      !Number.isSafeInteger(expectedVersion) || expectedVersion <= 0) return false;
  if (type === 'human.question.continue') return (answer === undefined || isText(answer, MAX_HUMAN_ANSWER_LENGTH)) &&
    Object.keys(value).every(key => ['type', 'questionId', 'conversationId', 'expectedVersion', 'requestId', 'answer'].includes(key));
  return type === 'human.question.decide' && isHumanQuestionDecision(decision);
}
