export const MAX_AGENT_MCP_TOOLS = 16;
export const MAX_PROFILE_MCP_TOOLS = 64;

export type McpToolEffect = 'read' | 'write';

export interface McpToolDescriptor {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; openWorldHint?: boolean };
}

export interface McpToolGrant {
  id: string;
  endpoint: string;
  name: string;
  description?: string;
  effect: McpToolEffect;
  destructive?: true;
  status: 'enabled' | 'disabled' | 'unverified';
}

export type McpRequest =
  | { type: 'mcp.list' }
  | { type: 'mcp.discover'; endpoint: string }
  | { type: 'mcp.trust'; discoveryId: string; toolName: string; effect?: McpToolEffect }
  | { type: 'mcp.disable'; toolId: string }
  | { type: 'mcp.recovery.review'; conversationId: string; invocationId: string; requestId: string };

export type McpValue =
  | { kind: 'mcp_catalog'; tools: McpToolGrant[] }
  | { kind: 'mcp_discovery'; discoveryId: string; expiresAt: number; endpoint: string;
      tools: { name: string; description?: string; inputSchema: Record<string, unknown>; canTrust: boolean;
        effect?: McpToolEffect; destructive?: true }[] }
  | { kind: 'mcp_grant'; tool: McpToolGrant }
  | { kind: 'mcp_recovery_reviewed'; invocationId: string };

const toolId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const toolName = /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,127}$/;

export function isMcpToolId(value: unknown): value is string {
  return typeof value === 'string' && toolId.test(value);
}

export function isMcpToolName(value: unknown): value is string {
  return typeof value === 'string' && toolName.test(value);
}

export function normalizeMcpEndpoint(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 1024 || /[\x00-\x20\x7f\\?#]/.test(value)) return;
  const https = /^https:\/\//i.test(value);
  const loopback = /^http:\/\/(?:127(?:\.\d{1,3}){3}|localhost|\[::1\])(?=[:/]|$)/i.test(value);
  if (!https && !loopback) return;
  try {
    const url = new URL(value);
    if (url.hostname && !url.username && !url.password) return url.href;
  } catch { /* Invalid configured endpoint. */ }
}

export function isMcpRequest(value: unknown): value is McpRequest {
  if (!value || typeof value !== 'object' || Array.isArray(value) || !('type' in value)) return false;
  switch (value.type) {
    case 'mcp.list': return true;
    case 'mcp.discover': return 'endpoint' in value && normalizeMcpEndpoint(value.endpoint) !== undefined;
    case 'mcp.trust': return 'discoveryId' in value && isMcpToolId(value.discoveryId) &&
      'toolName' in value && isMcpToolName(value.toolName) &&
      (!('effect' in value) || value.effect === undefined || value.effect === 'read' || value.effect === 'write');
    case 'mcp.disable': return 'toolId' in value && isMcpToolId(value.toolId);
    case 'mcp.recovery.review': return 'conversationId' in value && isMcpToolId(value.conversationId) &&
      'invocationId' in value && isMcpToolId(value.invocationId) && 'requestId' in value && isMcpToolId(value.requestId);
    default: return false;
  }
}
