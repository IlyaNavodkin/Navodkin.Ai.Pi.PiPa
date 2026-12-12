import type { TurnStatus } from './index';

export const SUBAGENT_CAPABILITY = 'subagent';
export const MAX_SUBAGENT_TASK_LENGTH = 4096;
export const MAX_SUBAGENT_TOOL_CALL_ID_LENGTH = 256;
export const MAX_ACTIVE_SUBAGENT_TURNS = 2;

export interface SubagentScope {
  projectId: string;
  parentConversationId: string;
  parentTurnId: string;
}

export interface SubagentInvocation extends SubagentScope {
  toolCallId: string;
  task: string;
}

export interface SubagentRun extends SubagentScope {
  id: string;
  childConversationId: string;
  childTurnId: string;
  status: TurnStatus;
  createdAt: string;
}

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const callId = new RegExp(`^[\\x21-\\x7e]{1,${MAX_SUBAGENT_TOOL_CALL_ID_LENGTH}}$`);

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function id(value: unknown): value is string {
  return typeof value === 'string' && uuid.test(value);
}

export function isSubagentScope(value: unknown): value is SubagentScope {
  return record(value) && id(value.projectId) && id(value.parentConversationId) && id(value.parentTurnId);
}

export function isSubagentTask(value: unknown): value is string {
  return typeof value === 'string' && value.length <= MAX_SUBAGENT_TASK_LENGTH && value.trim().length > 0 &&
    value.isWellFormed() && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value);
}

export function isSubagentTaskArgs(value: unknown): value is { task: string } {
  return record(value) && Object.keys(value).length === 1 && Object.hasOwn(value, 'task') && isSubagentTask(value.task);
}

export function isSubagentInvocation(value: unknown): value is SubagentInvocation {
  return record(value) && isSubagentScope(value) && typeof value.toolCallId === 'string' && callId.test(value.toolCallId) &&
    isSubagentTask(value.task);
}
