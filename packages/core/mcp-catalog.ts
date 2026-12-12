import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { isMcpToolId, isMcpToolName, MAX_PROFILE_MCP_TOOLS, normalizeMcpEndpoint,
  type McpToolDescriptor, type McpToolEffect, type McpToolGrant } from '../contracts/mcp';
import { RequestError } from './request-error';

type GrantRow = { id: string; endpoint: string; descriptor: string; definitionHash: string; signature: string; disabled: 0 | 1 };
type GrantAuthority = (create: boolean) => Buffer | undefined;
type McpToolCapability = Pick<McpToolGrant, 'effect' | 'destructive'>;
export interface ActiveMcpGrant extends McpToolCapability {
  id: string; endpoint: string; descriptor: McpToolDescriptor; definitionHash: string;
}

const columns = 'id, endpoint, descriptor, definition_hash AS definitionHash, signature, disabled';
const sha256 = /^[a-f0-9]{64}$/;

export function migrateMcpCatalog(db: DatabaseSync): void {
  db.exec(`CREATE TABLE mcp_grants (
    id TEXT PRIMARY KEY NOT NULL,
    endpoint TEXT NOT NULL,
    descriptor TEXT NOT NULL CHECK (json_valid(descriptor)),
    definition_hash TEXT NOT NULL CHECK (length(definition_hash) = 64),
    signature TEXT NOT NULL CHECK (length(signature) = 64),
    disabled INTEGER NOT NULL DEFAULT 0 CHECK (disabled IN (0, 1))
  )`);
}

function canonicalJson(value: unknown, depth = 0): unknown {
  if (depth > 32) throw new RangeError('MCP tool schema depth');
  if (value === null || typeof value === 'string' || typeof value === 'boolean' ||
      (typeof value === 'number' && Number.isFinite(value))) return value;
  if (Array.isArray(value)) return value.map(item => canonicalJson(item, depth + 1));
  if (!value || typeof value !== 'object') throw new TypeError('Invalid MCP tool schema value');
  return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([key, item]) => [key, canonicalJson(item, depth + 1)]));
}

function encodeDescriptor(descriptor: McpToolDescriptor): { json: string; capability: McpToolCapability } | undefined {
  const { name, description, annotations, inputSchema } = descriptor;
  if (!isMcpToolName(name) || (description !== undefined && (typeof description !== 'string' ||
      description.length > 2048 || description.includes('\0'))) || annotations?.openWorldHint !== false ||
      typeof annotations.readOnlyHint !== 'boolean' ||
      (annotations.destructiveHint !== undefined && typeof annotations.destructiveHint !== 'boolean') ||
      (annotations.readOnlyHint && annotations.destructiveHint === true) || !inputSchema ||
      Array.isArray(inputSchema) || inputSchema.type !== 'object') return;
  try {
    if (Buffer.byteLength(JSON.stringify(inputSchema)) > 8192) return;
    const json = JSON.stringify({ name, description, inputSchema: canonicalJson(inputSchema), annotations: {
      readOnlyHint: annotations.readOnlyHint, openWorldHint: false,
      ...(annotations.destructiveHint === undefined ? {} : { destructiveHint: annotations.destructiveHint }),
    } });
    return { json, capability: descriptorCapability(descriptor) };
  } catch { /* A non-JSON or oversized schema is not eligible. */ }
}

function descriptorCapability({ annotations }: McpToolDescriptor): McpToolCapability {
  return annotations?.readOnlyHint === false
    ? { effect: 'write', ...(annotations.destructiveHint !== false && { destructive: true }) }
    : { effect: 'read' };
}

export function eligibleMcpToolCapability(descriptor: McpToolDescriptor): McpToolCapability | undefined {
  return encodeDescriptor(descriptor)?.capability;
}

export function mcpToolDefinitionHash(descriptor: McpToolDescriptor): string | undefined {
  const encoded = encodeDescriptor(descriptor);
  if (encoded) return createHash('sha256').update(encoded.json).digest('hex');
}

function sign(key: Buffer, id: string, endpoint: string, definitionHash: string): Buffer {
  return createHmac('sha256', key).update(JSON.stringify(['mcp-grant-v1', id, endpoint, definitionHash])).digest();
}

export class McpCatalog {
  constructor(private readonly db: DatabaseSync, private readonly authority: GrantAuthority) {}

  list(): McpToolGrant[] {
    const rows = this.db.prepare(`SELECT ${columns} FROM mcp_grants ORDER BY rowid DESC LIMIT ?`).all(MAX_PROFILE_MCP_TOOLS) as GrantRow[];
    const key = this.key(false);
    return rows.map(row => this.summary(row, key));
  }

  get(id: string): McpToolGrant | undefined {
    const row = this.row(id);
    return row && this.summary(row, this.key(false));
  }

  trust(id: string, endpoint: string, descriptor: McpToolDescriptor, effect: McpToolEffect = 'read'): McpToolGrant {
    const encoded = encodeDescriptor(descriptor);
    if (!isMcpToolId(id) || normalizeMcpEndpoint(endpoint) !== endpoint || !encoded || encoded.capability.effect !== effect) {
      throw new RequestError('Проверьте выбранный инструмент MCP и разрешённое действие.');
    }
    const definitionHash = createHash('sha256').update(encoded.json).digest('hex');
    const existing = this.row(id);
    if (existing) {
      if (existing.endpoint !== endpoint || existing.definitionHash !== definitionHash) {
        throw new RequestError('Описание инструмента MCP изменилось. Обновите список.');
      }
      return this.summary(existing, this.key(false));
    }
    const count = this.db.prepare('SELECT count(*) AS total FROM mcp_grants').get()?.total;
    if (typeof count !== 'number' || count >= MAX_PROFILE_MCP_TOOLS) throw new RequestError('Достигнут лимит инструментов MCP в профиле.');
    const key = this.key(true);
    if (!key) throw new RequestError('Не удалось сохранить разрешение MCP в этом профиле.');
    const signature = sign(key, id, endpoint, definitionHash).toString('hex');
    this.db.prepare('INSERT INTO mcp_grants (id, endpoint, descriptor, definition_hash, signature) VALUES (?, ?, ?, ?, ?)')
      .run(id, endpoint, encoded.json, definitionHash, signature);
    return this.summary({ id, endpoint, descriptor: encoded.json, definitionHash, signature, disabled: 0 }, key);
  }

  disable(id: string): McpToolGrant {
    this.db.prepare('UPDATE mcp_grants SET disabled = 1 WHERE id = ?').run(id);
    const row = this.row(id);
    if (!row) throw new RequestError('Инструмент MCP не найден.');
    return this.summary(row, undefined);
  }

  getActive(id: string): ActiveMcpGrant | undefined {
    const row = this.row(id);
    if (!row || row.disabled || !this.valid(row, this.key(false))) return;
    const descriptor = JSON.parse(row.descriptor) as McpToolDescriptor;
    return { id, endpoint: row.endpoint, definitionHash: row.definitionHash, descriptor, ...descriptorCapability(descriptor) };
  }

  private row(id: string): GrantRow | undefined {
    return this.db.prepare(`SELECT ${columns} FROM mcp_grants WHERE id = ?`).get(id) as GrantRow | undefined;
  }

  private key(create: boolean): Buffer | undefined {
    try { return this.authority(create); } catch { return undefined; }
  }

  private valid(row: GrantRow, key: Buffer | undefined): boolean {
    if (!key || !sha256.test(row.signature) || normalizeMcpEndpoint(row.endpoint) !== row.endpoint) return false;
    const actualHash = createHash('sha256').update(row.descriptor).digest('hex');
    return actualHash === row.definitionHash && timingSafeEqual(Buffer.from(row.signature, 'hex'), sign(key, row.id, row.endpoint, actualHash));
  }

  private summary(row: GrantRow, key: Buffer | undefined): McpToolGrant {
    const descriptor = JSON.parse(row.descriptor) as McpToolDescriptor;
    const { name, description } = descriptor;
    return { id: row.id, endpoint: row.endpoint, name, ...(description !== undefined ? { description } : {}),
      ...descriptorCapability(descriptor), status: row.disabled ? 'disabled' : this.valid(row, key) ? 'enabled' : 'unverified' };
  }
}
