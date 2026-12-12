import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { isChatGroupRequest, MAX_CHAT_GROUP_NAME_LENGTH, MAX_CHAT_GROUPS_PER_PROJECT, normalizeChatGroupName,
  type ChatGroup, type ChatGroupPlacement, type ChatGroupPlacementResult, type ChatGroupRequest,
  type ChatGroupResult, type ChatGroupState } from '../contracts/chat-groups';
import { RequestError } from './request-error';

type Create = Extract<ChatGroupRequest, { type: 'chat.group.create' }>;
type Rename = Extract<ChatGroupRequest, { type: 'chat.group.rename' }>;
type Move = Extract<ChatGroupRequest, { type: 'chat.group.move' }>;
type Mutation = Create | Rename | Move;
type MutationResult = ChatGroupResult | ChatGroupPlacementResult;

const groupColumns = 'id, project_id AS projectId, name, version';
const placementColumns = 'conversation_id AS conversationId, group_id AS groupId, version';
export const CHAT_GROUP_SCHEMA_VERSION = 20;

export function migrateChatGroups(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE chat_groups (
      sequence INTEGER PRIMARY KEY,
      id TEXT NOT NULL UNIQUE,
      project_id TEXT NOT NULL REFERENCES projects(id),
      name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND ${MAX_CHAT_GROUP_NAME_LENGTH}),
      version INTEGER NOT NULL CHECK (version >= 1),
      UNIQUE (id, project_id)
    );
    CREATE INDEX chat_group_project_order ON chat_groups(project_id, sequence);
    CREATE UNIQUE INDEX chat_group_conversation_key ON conversations(id, project_id);
    CREATE TABLE chat_group_placements (
      conversation_id TEXT PRIMARY KEY NOT NULL,
      project_id TEXT NOT NULL,
      group_id TEXT,
      version INTEGER NOT NULL CHECK (version >= 1),
      FOREIGN KEY (conversation_id, project_id) REFERENCES conversations(id, project_id),
      FOREIGN KEY (group_id, project_id) REFERENCES chat_groups(id, project_id)
    );
    CREATE INDEX chat_group_placement_project ON chat_group_placements(project_id, conversation_id);
    CREATE TABLE chat_group_requests (
      project_id TEXT NOT NULL REFERENCES projects(id),
      request_id TEXT NOT NULL,
      payload_hash TEXT NOT NULL CHECK (length(payload_hash) = 64),
      result TEXT NOT NULL CHECK (json_valid(result)),
      PRIMARY KEY (project_id, request_id)
    );
    PRAGMA user_version = ${CHAT_GROUP_SCHEMA_VERSION};
  `);
}

export class ChatGroups {
  constructor(private readonly db: DatabaseSync, private readonly transaction: <T>(operation: () => T) => T) {}

  list(projectId: string): ChatGroupState {
    this.requireProject(projectId);
    const groups = this.db.prepare(`SELECT ${groupColumns} FROM chat_groups WHERE project_id = ? ORDER BY sequence`)
      .all(projectId) as unknown as ChatGroup[];
    const placements = this.db.prepare(`SELECT ${placementColumns} FROM chat_group_placements WHERE project_id = ? ORDER BY conversation_id`)
      .all(projectId) as unknown as ChatGroupPlacement[];
    return { kind: 'chat_groups', projectId, groups: groups.map(row => ({ ...row })), placements: placements.map(row => ({ ...row })) };
  }

  create(request: Create): ChatGroupResult {
    const name = normalizeChatGroupName(request.name);
    if (!name) throw new RequestError('Введите название группы допустимой длины.');
    return this.apply<ChatGroupResult>(request, [name], () => {
      if (this.db.prepare('SELECT 1 FROM chat_groups WHERE project_id = ? LIMIT 1 OFFSET ?')
        .get(request.projectId, MAX_CHAT_GROUPS_PER_PROJECT - 1)) throw new RequestError('Достигнут лимит групп чатов проекта.');
      const group = { id: randomUUID(), projectId: request.projectId, name, version: 1 };
      this.db.prepare('INSERT INTO chat_groups (id, project_id, name, version) VALUES (?, ?, ?, ?)')
        .run(group.id, group.projectId, group.name, group.version);
      return { kind: 'chat_group', group };
    });
  }

  rename(request: Rename): ChatGroupResult {
    const { projectId, groupId, expectedVersion } = request;
    const name = normalizeChatGroupName(request.name);
    if (!name) throw new RequestError('Введите название группы допустимой длины.');
    return this.apply<ChatGroupResult>(request, [groupId, expectedVersion, name], () => {
      const group = this.requireGroup(projectId, groupId);
      if (group.version !== expectedVersion) throw new RequestError('Группа чатов изменилась. Обновите список.');
      if (group.name === name) return { kind: 'chat_group', group };
      const next = { ...group, name, version: group.version + 1 };
      this.db.prepare('UPDATE chat_groups SET name = ?, version = ? WHERE project_id = ? AND id = ?')
        .run(next.name, next.version, projectId, groupId);
      return { kind: 'chat_group', group: next };
    });
  }

  move(request: Move): ChatGroupPlacementResult {
    const { projectId, conversationId, groupId, expectedVersion } = request;
    return this.apply<ChatGroupPlacementResult>(request, [conversationId, groupId, expectedVersion], () => {
      if (!this.db.prepare('SELECT 1 FROM conversations WHERE project_id = ? AND id = ?').get(projectId, conversationId)) {
        throw new RequestError('Чат не найден в этом проекте.');
      }
      if (groupId !== null) this.requireGroup(projectId, groupId);
      const existing = this.db.prepare(`SELECT ${placementColumns} FROM chat_group_placements WHERE project_id = ? AND conversation_id = ?`)
        .get(projectId, conversationId) as ChatGroupPlacement | undefined;
      const placement = existing ? { ...existing } : { conversationId, groupId: null, version: 0 };
      if (placement.version !== expectedVersion) throw new RequestError('Группа этого чата изменилась. Обновите список.');
      if (placement.groupId === groupId) return { kind: 'chat_group_placement', placement };
      const next = { conversationId, groupId, version: placement.version + 1 };
      this.db.prepare(`INSERT INTO chat_group_placements (conversation_id, project_id, group_id, version) VALUES (?, ?, ?, ?)
        ON CONFLICT (conversation_id) DO UPDATE SET group_id = excluded.group_id, version = excluded.version`)
        .run(conversationId, projectId, groupId, next.version);
      return { kind: 'chat_group_placement', placement: next };
    });
  }

  private requireProject(projectId: string): void {
    if (!this.db.prepare('SELECT 1 FROM projects WHERE id = ?').get(projectId)) throw new RequestError('Проект не найден.');
  }

  private requireGroup(projectId: string, groupId: string): ChatGroup {
    const group = this.db.prepare(`SELECT ${groupColumns} FROM chat_groups WHERE project_id = ? AND id = ?`)
      .get(projectId, groupId) as ChatGroup | undefined;
    if (!group) throw new RequestError('Группа не найдена в этом проекте.');
    return { ...group };
  }

  private apply<Result extends MutationResult>(request: Mutation, fields: unknown[], operation: () => Result): Result {
    if (!isChatGroupRequest(request)) throw new RequestError('Некорректная операция с группой чатов.');
    const { projectId, requestId } = request;
    const payloadHash = createHash('sha256').update(JSON.stringify([request.type, ...fields])).digest('hex');
    return this.transaction(() => {
      this.requireProject(projectId);
      const stored = this.db.prepare('SELECT payload_hash, result FROM chat_group_requests WHERE project_id = ? AND request_id = ?')
        .get(projectId, requestId) as { payload_hash: string; result: string } | undefined;
      if (stored) {
        if (stored.payload_hash !== payloadHash) throw new RequestError('Конфликт requestId группы чатов.');
        return JSON.parse(stored.result) as Result;
      }
      const result = operation();
      this.db.prepare('INSERT INTO chat_group_requests (project_id, request_id, payload_hash, result) VALUES (?, ?, ?, ?)')
        .run(projectId, requestId, payloadHash, JSON.stringify(result));
      return result;
    });
  }
}
