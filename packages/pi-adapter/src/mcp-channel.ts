import { lstatSync } from "node:fs";
import { createConnection } from "node:net";
import { dirname } from "node:path";

export const mcpEnvironment = { endpoint: "PIPA_MCP_ENDPOINT", token: "PIPA_MCP_TOKEN", tools: "PIPA_MCP_TOOLS" } as const;
export const MAX_MCP_PIPE_REQUEST_BYTES = 24 * 1024;
export const MAX_MCP_PIPE_REPLY_BYTES = 100 * 1024;
export const MAX_MCP_TOOL_TEXT_BYTES = 16 * 1024;
export const MCP_PIPE_TIMEOUT_MS = 35_000;

const maxToolConfigBytes = 16 * 1024;
const maxTools = 16;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const endpointShape = /^\\\\\.\\pipe\\pipa-mcp-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const tokenShape = /^[A-Za-z0-9_-]{43}$/;
const callIdShape = /^[\x21-\x7e]{1,256}$/;

export interface McpToolDefinition {
  id: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface McpConnectionOptions {
  endpoint: string;
  token: string;
  tools: readonly McpToolDefinition[];
}

export type McpBrokerOutcome =
  | { kind: "returned"; isError: boolean; text: string; truncated: boolean }
  | { kind: "unknown" | "rejected"; reason: string };

export type McpBrokerReply = { ok: true; result: McpBrokerOutcome } | { ok: false; error: string };

export interface McpPipeRequest {
  token: string;
  toolId: string;
  toolCallId: string;
  args: Record<string, unknown>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isEndpoint(endpoint: unknown): endpoint is string {
  if (typeof endpoint !== "string") return false;
  if (endpointShape.test(endpoint)) return true;
  if (process.platform !== "darwin" || !/^\/tmp\/pipa-subagent-[a-zA-Z0-9]{6}\/delegate\.sock$/.test(endpoint)) return false;
  try {
    const dir = lstatSync(dirname(endpoint));
    const socket = lstatSync(endpoint);
    const uid = process.getuid?.();
    return dir.isDirectory() && dir.uid === uid && (dir.mode & 0o777) === 0o700 &&
      socket.isSocket() && socket.uid === uid && (socket.mode & 0o777) === 0o600;
  } catch { return false; }
}

function isToken(token: unknown): token is string {
  return typeof token === "string" && tokenShape.test(token);
}

function isToolId(id: unknown): id is string {
  return typeof id === "string" && uuid.test(id);
}

export function isMcpPipeRequest(value: unknown): value is McpPipeRequest {
  return isRecord(value) && Object.keys(value).length === 4 &&
    ["token", "toolId", "toolCallId", "args"].every(key => Object.hasOwn(value, key)) &&
    isToken(value.token) && isToolId(value.toolId) && typeof value.toolCallId === "string" &&
    callIdShape.test(value.toolCallId) && isRecord(value.args);
}

function isToolDefinition(value: unknown): value is McpToolDefinition {
  return isRecord(value) && isToolId(value.id) && typeof value.description === "string" &&
    value.description.trim().length > 0 && value.description.length <= 1024 && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value.description) &&
    isRecord(value.inputSchema) && value.inputSchema.type === "object" &&
    (value.inputSchema.properties === undefined || isRecord(value.inputSchema.properties));
}

function approvedTools(tools: unknown): tools is McpToolDefinition[] {
  return Array.isArray(tools) && tools.length > 0 && tools.length <= maxTools && tools.every(isToolDefinition) &&
    new Set(tools.map(tool => tool.id.toLowerCase())).size === tools.length;
}

export function mcpToolAlias(id: string): string {
  if (!isToolId(id)) throw new Error("Некорректный идентификатор инструмента MCP.");
  return `mcp_${id.replaceAll("-", "").toLowerCase()}`;
}

export function mcpExtensionEnv(connection: McpConnectionOptions): Record<typeof mcpEnvironment[keyof typeof mcpEnvironment], string> {
  const { endpoint, token, tools } = connection;
  if (!isEndpoint(endpoint) || !isToken(token) || !approvedTools(tools)) throw new Error("Некорректная конфигурация MCP.");
  let encoded: string;
  try {
    encoded = JSON.stringify(tools.map(({ id, description, inputSchema }) => ({ id, description, inputSchema })));
  } catch { throw new Error("Некорректная схема MCP."); }
  if (Buffer.byteLength(encoded) > maxToolConfigBytes || encoded.includes(token)) throw new Error("Некорректная схема MCP.");
  return { [mcpEnvironment.endpoint]: endpoint, [mcpEnvironment.token]: token, [mcpEnvironment.tools]: encoded };
}

export function readMcpExtensionEnv(env: NodeJS.ProcessEnv): McpConnectionOptions | undefined {
  const endpoint = env[mcpEnvironment.endpoint];
  const token = env[mcpEnvironment.token];
  const encoded = env[mcpEnvironment.tools];
  if (!isEndpoint(endpoint) || !isToken(token) || !encoded || Buffer.byteLength(encoded) > maxToolConfigBytes || encoded.includes(token)) return;
  try {
    const tools: unknown = JSON.parse(encoded);
    if (approvedTools(tools)) return { endpoint, token, tools };
  } catch { /* Invalid extension configuration. */ }
}

function parseReply(line: Buffer, token: string): McpBrokerOutcome {
  try {
    const reply: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(line));
    if (isRecord(reply)) {
      // The broker reserves ok:false for rejection before any external tool call.
      if (reply.ok === false && typeof reply.error === "string") return { kind: "rejected", reason: "denied" };
      if (reply.ok === true && isRecord(reply.result)) {
        const { kind, isError, text, truncated, reason } = reply.result;
        if (kind === "returned" && typeof isError === "boolean" && typeof text === "string" &&
          Buffer.byteLength(text) <= MAX_MCP_TOOL_TEXT_BYTES && typeof truncated === "boolean") {
          return { kind, isError, text: text.replaceAll(token, "[скрыто]"), truncated };
        }
        if ((kind === "unknown" || kind === "rejected") && typeof reason === "string" && reason.length <= 128) {
          return { kind, reason: "broker" };
        }
      }
    }
  } catch { /* A malformed response cannot confirm an outcome. */ }
  return { kind: "unknown", reason: "response" };
}

export async function exchangeMcpTool(connection: McpConnectionOptions, toolId: string, toolCallId: string,
  args: Record<string, unknown>, signal?: AbortSignal): Promise<McpBrokerOutcome> {
  const { endpoint, token, tools } = connection;
  const request = { token, toolId, toolCallId, args };
  if (!isEndpoint(endpoint) || !isMcpPipeRequest(request) || !tools.some(tool => tool.id === toolId)) {
    return { kind: "rejected", reason: "invalid_request" };
  }
  if (signal?.aborted) return { kind: "rejected", reason: "cancelled" };
  let outgoing: string;
  try { outgoing = JSON.stringify(request) + "\n"; }
  catch { return { kind: "rejected", reason: "invalid_request" }; }
  if (Buffer.byteLength(outgoing) > MAX_MCP_PIPE_REQUEST_BYTES) return { kind: "rejected", reason: "invalid_request" };

  let sent = false;
  let settled = false;
  const reply = Promise.withResolvers<McpBrokerOutcome>();
  let socket;
  try { socket = createConnection({ path: endpoint }); }
  catch { return { kind: "rejected", reason: "unavailable" }; }

  const finish = (outcome: McpBrokerOutcome) => {
    if (settled) return;
    settled = true;
    reply.resolve(outcome);
  };
  const fail = (reason: string) => finish({ kind: sent ? "unknown" : "rejected", reason });
  const onAbort = () => fail("cancelled");
  const deadline = setTimeout(() => fail("timeout"), MCP_PIPE_TIMEOUT_MS);
  const fragments: Buffer[] = [];
  let bytes = 0;
  try {
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();
    socket.once("error", () => fail("unavailable"));
    socket.once("close", () => fail("response"));
    socket.once("connect", () => {
      if (settled) return;
      sent = true;
      socket.write(outgoing);
    });
    socket.on("data", (part: Buffer) => {
      if (settled || !sent) return;
      bytes += part.byteLength;
      const end = part.indexOf(10);
      if (bytes > MAX_MCP_PIPE_REPLY_BYTES || (end !== -1 && end !== part.byteLength - 1)) return fail("response");
      if (end === -1) { fragments.push(part); return; }
      fragments.push(part.subarray(0, end));
      finish(parseReply(Buffer.concat(fragments, bytes - 1), token));
    });
    return await reply.promise;
  } finally {
    clearTimeout(deadline);
    signal?.removeEventListener("abort", onAbort);
    socket.destroy();
  }
}
