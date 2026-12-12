import { createHash, randomUUID } from 'node:crypto';
import { isMcpToolId, MAX_AGENT_MCP_TOOLS, normalizeMcpEndpoint, type McpToolDescriptor, type McpToolEffect,
  type McpValue } from '../contracts/mcp';
import type { McpBrokerOutcome, McpToolDefinition } from '../pi-adapter/src/mcp-channel';
import { eligibleMcpToolCapability, McpCatalog, mcpToolDefinitionHash } from './mcp-catalog';
import { McpInvocationJournal } from './mcp-invocations';
import { openMcpConnection } from './mcp-transport';
import { RequestError } from './request-error';

type Discovery = { endpoint: string; expiresAt: number; tools: Map<string, McpToolDescriptor> };
type DiscoveryValue = Extract<McpValue, { kind: 'mcp_discovery' }>;
type Invocation = { conversationId: string; turnId: string; toolId: string; toolCallId: string; args: Record<string, unknown> };
type ToolAccess = 'read' | 'read-write';
const MAX_DISCOVERIES = 16;
const DISCOVERY_MS = 3 * 60_000;
const MAX_CONCURRENT_DISCOVERY = 2;
const MAX_SELECTION_BYTES = 16 * 1024;

function grantId(discovery: string, name: string): string {
  const hash = createHash('sha256').update(JSON.stringify([discovery, name])).digest('hex');
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-${hash.slice(12, 16)}-${hash.slice(16, 20)}-${hash.slice(20, 32)}`;
}

export class McpRuntime {
  private readonly discoveries = new Map<string, Discovery>();
  private readonly pending = new Map<string, Promise<DiscoveryValue>>();

  constructor(private readonly catalog: McpCatalog, private readonly journal: McpInvocationJournal) {}

  get discovering(): boolean { return this.pending.size > 0; }

  async settle(): Promise<void> { await Promise.allSettled(this.pending.values()); }

  discover(address: string, signal: AbortSignal): Promise<DiscoveryValue> {
    const endpoint = normalizeMcpEndpoint(address);
    if (!endpoint) throw new RequestError('Укажите HTTPS-адрес MCP или HTTP-адрес на loopback.');
    const existing = this.pending.get(endpoint);
    if (existing) return existing;
    if (this.pending.size >= MAX_CONCURRENT_DISCOVERY) throw new RequestError('Дождитесь завершения поиска инструментов MCP.');
    const pending = this.listEndpoint(endpoint, signal).finally(() => { this.pending.delete(endpoint); });
    this.pending.set(endpoint, pending);
    return pending;
  }

  trust(discoveryId: string, name: string, effect: McpToolEffect = 'read'): McpValue {
    const id = grantId(discoveryId, name);
    const existing = this.catalog.get(id);
    if (existing) {
      if (existing.effect !== effect) throw new RequestError('Выберите действие, указанное в разрешении MCP.');
      return { kind: 'mcp_grant', tool: existing };
    }
    const discovery = this.discoveries.get(discoveryId);
    const descriptor = discovery?.tools.get(name);
    if (!discovery || discovery.expiresAt <= Date.now() || !descriptor) {
      throw new RequestError('Результат поиска инструментов устарел. Заново откройте каталог MCP.');
    }
    return { kind: 'mcp_grant', tool: this.catalog.trust(id, discovery.endpoint, descriptor, effect) };
  }

  definitions(ids: readonly string[], access: ToolAccess = 'read'): McpToolDefinition[] {
    if (ids.length > MAX_AGENT_MCP_TOOLS || new Set(ids).size !== ids.length || !ids.every(isMcpToolId)) {
      throw new RequestError('Выберите доступные инструменты MCP из каталога.');
    }
    const definitions = ids.map(id => {
      const grant = this.catalog.getActive(id);
      if (!grant) throw new RequestError('Разрешение MCP недоступно. Проверьте инструменты агента.');
      if (grant.effect === 'write' && access === 'read') throw new RequestError('Запись через MCP доступна только в обычном чате с агентом.');
      const { name, description, inputSchema } = grant.descriptor;
      const effect = grant.effect === 'write' ? 'This tool changes data on its MCP server. ' : '';
      const summary = [name, description].filter(Boolean).join(' — ');
      const label = (effect + summary).replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 1024);
      return { id, description: label, inputSchema };
    });
    if (Buffer.byteLength(JSON.stringify(definitions)) > MAX_SELECTION_BYTES) {
      throw new RequestError('Схемы выбранных инструментов MCP превышают допустимый размер.');
    }
    return definitions;
  }

  async invoke(request: Invocation, signal: AbortSignal, access: ToolAccess, authorized: () => boolean): Promise<McpBrokerOutcome> {
    const liveGrant = () => {
      const grant = this.catalog.getActive(request.toolId);
      if (grant && (grant.effect === 'read' || access === 'read-write')) return grant;
    };
    const grant = liveGrant();
    if (!grant || signal.aborted || !authorized()) return { kind: 'rejected', reason: 'denied' };
    const id = this.journal.reserve(request);
    if (!id) return { kind: 'rejected', reason: 'recovery-or-duplicate' };
    let result: McpBrokerOutcome;
    try { result = await this.call(grant, request.args, signal, () => !signal.aborted && authorized() &&
      liveGrant()?.definitionHash === grant.definitionHash && this.journal.dispatch(id)); }
    catch { result = { kind: 'unknown', reason: 'response' }; }
    if (grant.effect === 'write' && result.kind === 'returned' && result.isError) {
      result = { kind: 'unknown', reason: 'response' };
    }
    const stored = this.journal.finish(id, result.kind);
    if (stored === 'returned' && result.kind === 'returned') return result;
    if (stored === 'rejected') return { kind: 'rejected', reason: 'preflight' };
    return { kind: 'unknown', reason: 'response' };
  }

  private async listEndpoint(endpoint: string, signal: AbortSignal): Promise<DiscoveryValue> {
    const opened = await openMcpConnection(endpoint, { signal, timeoutMs: 8_000 });
    if (opened.kind === 'rejected') throw new RequestError('Не удалось подключиться к серверу MCP. Проверьте адрес и версию протокола.');
    try {
      const listed = await opened.connection.listTools(signal);
      if (listed.kind === 'rejected' || signal.aborted) throw new RequestError('Сервер MCP не вернул список инструментов.');
      const discoveryId = randomUUID();
      const now = Date.now();
      for (const [previous, item] of this.discoveries) if (item.expiresAt <= now) this.discoveries.delete(previous);
      if (this.discoveries.size >= MAX_DISCOVERIES) this.discoveries.delete(this.discoveries.keys().next().value!);
      const expiresAt = now + DISCOVERY_MS;
      const tools = listed.tools.map(tool => {
        const { name, description, inputSchema } = tool;
        const capability = eligibleMcpToolCapability(tool);
        return { name, ...(description !== undefined ? { description } : {}), inputSchema, canTrust: capability !== undefined, ...capability };
      });
      this.discoveries.set(discoveryId, { endpoint, expiresAt, tools: new Map(listed.tools.map(tool => [tool.name, tool])) });
      return { kind: 'mcp_discovery', discoveryId, expiresAt, endpoint, tools };
    } finally { await opened.connection.close().catch(() => undefined); }
  }

  private async call(grant: NonNullable<ReturnType<McpCatalog['getActive']>>, args: Record<string, unknown>,
    signal: AbortSignal, beforeDispatch: () => boolean): Promise<McpBrokerOutcome> {
    const [{ Type }, { Value }] = await Promise.all([import('typebox'), import('typebox/value')]);
    if (!Value.Check(Type.Unsafe(grant.descriptor.inputSchema), args)) return { kind: 'rejected', reason: 'arguments' };
    const opened = await openMcpConnection(grant.endpoint, { signal, timeoutMs: 8_000 });
    if (opened.kind === 'rejected') return { kind: 'rejected', reason: 'connection' };
    const { connection } = opened;
    try {
      const listed = await connection.listTools(signal);
      const live = listed.kind === 'listed' ? listed.tools.find(tool => tool.name === grant.descriptor.name) : undefined;
      if (!live || mcpToolDefinitionHash(live) !== grant.definitionHash) return { kind: 'rejected', reason: 'definition-changed' };
      return await connection.callTool({ name: grant.descriptor.name, args, beforeDispatch, signal });
    } finally { await connection.close().catch(() => undefined); }
  }
}
