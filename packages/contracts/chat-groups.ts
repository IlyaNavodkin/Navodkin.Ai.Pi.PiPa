export const MAX_CHAT_GROUP_NAME_LENGTH = 96;
export const MAX_CHAT_GROUPS_PER_PROJECT = 128;

export interface ChatGroup {
  id: string;
  projectId: string;
  name: string;
  version: number;
}

export interface ChatGroupPlacement {
  conversationId: string;
  groupId: string | null;
  version: number;
}

export interface ChatGroupState {
  kind: 'chat_groups';
  projectId: string;
  groups: ChatGroup[];
  placements: ChatGroupPlacement[];
}

export type ChatGroupRequest =
  | { type: 'chat.group.list'; projectId: string }
  | { type: 'chat.group.create'; projectId: string; requestId: string; name: string }
  | { type: 'chat.group.rename'; projectId: string; requestId: string; groupId: string; expectedVersion: number; name: string }
  | { type: 'chat.group.move'; projectId: string; requestId: string; conversationId: string; groupId: string | null; expectedVersion: number };

export interface ChatGroupResult {
  kind: 'chat_group';
  group: ChatGroup;
}

export interface ChatGroupPlacementResult {
  kind: 'chat_group_placement';
  placement: ChatGroupPlacement;
}

export type ChatGroupValue = ChatGroupState | ChatGroupResult | ChatGroupPlacementResult;

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const commandId = /^[a-zA-Z0-9_.:-]{1,128}$/;

function version(value: unknown, initial: number): boolean {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= initial;
}

function id(value: unknown): boolean {
  return typeof value === 'string' && uuid.test(value);
}

export function normalizeChatGroupName(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > MAX_CHAT_GROUP_NAME_LENGTH || /[\x00-\x1f\x7f]/.test(value)) return;
  const name = value.trim().normalize('NFC');
  return name.length > 0 && name.length <= MAX_CHAT_GROUP_NAME_LENGTH ? name : undefined;
}

export function isChatGroupRequest(value: unknown): value is ChatGroupRequest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const command = value as Record<string, unknown>;
  if (!id(command.projectId)) return false;
  const fields = Object.keys(command).length;
  if (command.type === 'chat.group.list') return fields === 2;
  if (typeof command.requestId !== 'string' || !commandId.test(command.requestId)) return false;
  switch (command.type) {
    case 'chat.group.create': return fields === 4 && normalizeChatGroupName(command.name) !== undefined;
    case 'chat.group.rename': return fields === 6 && id(command.groupId) && version(command.expectedVersion, 1) &&
      normalizeChatGroupName(command.name) !== undefined;
    case 'chat.group.move': return fields === 6 && id(command.conversationId) &&
      (command.groupId === null || id(command.groupId)) && version(command.expectedVersion, 0);
    default: return false;
  }
}
