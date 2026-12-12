export const MAX_TERMINAL_DIMENSION = 512;
export const MAX_TERMINAL_INPUT_CHARS = 16_384;

export type TerminalProjectRequest = { type: 'terminal.resolveProject'; projectId: string };

export type TerminalCommand = { projectId: string } & (
  | { type: 'snapshot' }
  | { type: 'start'; cols: number; rows: number }
  | { type: 'write'; sessionId: string; data: string }
  | { type: 'resize'; sessionId: string; cols: number; rows: number }
  | { type: 'stop'; sessionId: string }
);

export interface TerminalState {
  projectId: string;
  sessionId: string;
  status: 'starting' | 'running' | 'stopping' | 'exited' | 'stopped' | 'failed' | 'unknown';
  exitCode?: number;
}

export type TerminalEvent = { kind: 'state'; state: TerminalState }
  | { kind: 'output'; projectId: string; sessionId: string; offset: number; data: Uint8Array };

export type TerminalResult = { kind: 'snapshot'; state: TerminalState | null; offset: number; data: Uint8Array }
  | Extract<TerminalEvent, { kind: 'state' }>
  | { kind: 'accepted' }
  | { kind: 'rejected'; reason: 'unavailable' | 'project_unavailable' | 'busy' | 'stale' | 'backpressure' };

const identifier = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);
const dimension = (value: unknown) => typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= MAX_TERMINAL_DIMENSION;

function exact(value: Record<string, unknown>, fields: string[]) {
  return Object.keys(value).length === fields.length && fields.every(field => Object.hasOwn(value, field));
}

export function isTerminalCommand(value: unknown): value is TerminalCommand {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const command = value as Record<string, unknown>;
  if (!identifier(command.projectId)) return false;
  if (command.type === 'snapshot') return exact(command, ['type', 'projectId']);
  if (command.type === 'start') {
    return exact(command, ['type', 'projectId', 'cols', 'rows']) && dimension(command.cols) && dimension(command.rows);
  }
  if (!identifier(command.sessionId)) return false;
  switch (command.type) {
    case 'write':
      return exact(command, ['type', 'projectId', 'sessionId', 'data']) && typeof command.data === 'string' &&
        command.data.length > 0 && command.data.length <= MAX_TERMINAL_INPUT_CHARS;
    case 'resize':
      return exact(command, ['type', 'projectId', 'sessionId', 'cols', 'rows']) && dimension(command.cols) && dimension(command.rows);
    case 'stop':
      return exact(command, ['type', 'projectId', 'sessionId']);
    default:
      return false;
  }
}

export function isTerminalProjectRequest(value: unknown): value is TerminalProjectRequest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const request = value as Record<string, unknown>;
  return request.type === 'terminal.resolveProject' && identifier(request.projectId) && exact(request, ['type', 'projectId']);
}
