import { Agent as HttpAgent, request as httpRequest } from 'node:http';
import { Agent as HttpsAgent, request as httpsRequest } from 'node:https';
import { Readable } from 'node:stream';
import { rootCertificates } from 'node:tls';
import type { CallToolResult, McpFetch, Tool } from '@earendil-works/pi-mcp' with { 'resolution-mode': 'import' };

const protocol = '2025-11-25';
const defaultTimeoutMs = 10_000;
const maxTimeoutMs = 30_000;
const maxRequestBytes = 24 * 1024;
const maxResponseBytes = 64 * 1024;
const maxDiscoveryBytes = 256 * 1024;
const maxDiscoveryPages = 8;
const maxTools = 64;
const maxSchemaBytes = 8192;
const maxTextBytes = 16 * 1024;
const toolName = /^[A-Za-z0-9_.-]{1,128}$/;
const hintKeys = ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint'] as const;
const outgoingHeaders = ['accept', 'content-type', 'mcp-session-id', 'mcp-protocol-version'];
const httpAgent = new HttpAgent({ keepAlive: false });
const httpsAgent = new HttpsAgent({ keepAlive: false, rejectUnauthorized: true, ca: [...rootCertificates] });

type OpenReason = 'endpoint' | 'configuration' | 'cancelled' | 'protocol' | 'timeout' | 'response';
type UnavailableReason = 'closed' | 'busy' | 'cancelled';
type TransportFailure = 'cancelled' | 'timeout' | 'response';

export interface McpToolListing {
  name: string;
  title?: string;
  description?: string;
  inputSchema: Tool['inputSchema'];
  // Remote hints are display metadata. The broker supplies the trusted effect policy.
  annotations?: Partial<Record<typeof hintKeys[number], boolean>>;
}

export interface McpCallRequest {
  name: string;
  args: Record<string, unknown>;
  signal?: AbortSignal;
  beforeDispatch(): boolean;
}

export type McpCallOutcome =
  | { kind: 'rejected'; reason: UnavailableReason | TransportFailure | 'invalid_request' | 'denied' }
  | { kind: 'returned'; isError: boolean; text: string; truncated: boolean }
  | { kind: 'unknown'; reason: TransportFailure };

export type McpDiscovery =
  | { kind: 'listed'; tools: McpToolListing[] }
  | { kind: 'rejected'; reason: UnavailableReason | TransportFailure };

export interface McpConnection {
  listTools(signal?: AbortSignal): Promise<McpDiscovery>;
  callTool(request: McpCallRequest): Promise<McpCallOutcome>;
  close(): Promise<void>;
}

export type McpOpen = { kind: 'ready'; connection: McpConnection } | { kind: 'rejected'; reason: OpenReason };

type Operation = {
  signal: AbortSignal;
  deadline: AbortSignal;
  responseBytesLeft: number;
  finish(): void;
} & (
  | { kind: 'connect'; initialized: boolean; incompatible: boolean }
  | { kind: 'list'; pages: number }
  | { kind: 'call'; beforeDispatch(): boolean; dispatched: boolean; denied: boolean; invalid: boolean }
);

function parseEndpoint(value: string): URL | undefined {
  if (!/^https?:\/\//i.test(value) || value.length > 2048 || /[\x00-\x20\x7f#]/.test(value)) return;
  try {
    const url = new URL(value);
    if (!url.hostname || url.username || url.password) return;
    if (url.protocol === 'https:') return url;
    if (url.protocol === 'http:' && (/^127(?:\.\d{1,3}){3}$/.test(url.hostname) ||
      url.hostname === '[::1]' || url.hostname === 'localhost')) return url;
  } catch { /* Invalid configured endpoint. */ }
}

// Node's explicit agents bypass the global fetch proxy/dispatcher. Headers are SDK-generated only.
function sendHttp(endpoint: URL, init: RequestInit, payload: string, operation: Operation): Promise<Response> {
  const headers = new Headers(init.headers);
  const wireHeaders: Record<string, string> = { 'content-length': String(Buffer.byteLength(payload)) };
  for (const key of outgoingHeaders) {
    const value = headers.get(key);
    if (value !== null) wireHeaders[key] = value;
  }
  const target = new URL(endpoint);
  if (target.protocol === 'http:' && target.hostname === 'localhost') {
    // Keep an explicitly configured localhost endpoint inside loopback even if name resolution is overridden.
    wireHeaders.host = target.host;
    target.hostname = '127.0.0.1';
  }
  const signal = init.signal ? AbortSignal.any([operation.signal, init.signal]) : operation.signal;
  const isHttps = target.protocol === 'https:';
  const request = isHttps ? httpsRequest : httpRequest;
  signal.throwIfAborted();
  if (operation.kind === 'call') {
    operation.denied = true;
    if (operation.beforeDispatch() !== true) throw new Error('MCP dispatch denied');
    operation.denied = false;
    signal.throwIfAborted();
    operation.dispatched = true;
  }
  return new Promise((resolve, reject) => {
    const outgoing = request(target, { method: 'POST', headers: wireHeaders, signal, maxHeaderSize: 8192,
      agent: isHttps ? httpsAgent : httpAgent }, incoming => {
      const { statusCode = 502, headers: responseHeaders } = incoming;
      if (statusCode >= 300 && statusCode < 400) {
        incoming.destroy();
        return reject(new Error('MCP redirect blocked'));
      }
      try {
        const headers = new Headers();
        for (const key of ['content-type', 'mcp-session-id', 'mcp-protocol-version']) {
          const value = responseHeaders[key];
          if (typeof value === 'string') headers.set(key, value);
        }
        let body: ReadableStream<Uint8Array> | null = null;
        if (statusCode === 204 || statusCode === 205) incoming.resume();
        else {
          let bytes = 0;
          body = (Readable.toWeb(incoming) as ReadableStream<Uint8Array>).pipeThrough(new TransformStream({
            transform(chunk, controller) {
              bytes += chunk.byteLength;
              operation.responseBytesLeft -= chunk.byteLength;
              if (bytes > maxResponseBytes || operation.responseBytesLeft < 0) {
                controller.error(new Error('MCP response exceeded the byte limit'));
                return;
              }
              controller.enqueue(chunk);
            },
          }));
        }
        resolve(new Response(body, { status: statusCode, headers }));
      } catch (error) {
        incoming.destroy();
        reject(error);
      }
    });
    outgoing.once('error', reject);
    outgoing.end(payload);
  });
}

function rejectReason(operation: Operation): TransportFailure {
  if (operation.deadline.aborted) return 'timeout';
  return operation.signal.aborted ? 'cancelled' : 'response';
}

function resultText(result: CallToolResult): { text: string; truncated: boolean } {
  const blocks = result.content.filter(block => block.type === 'text');
  const text = blocks.map(block => block.text).join('\n') ||
    (result.structuredContent === undefined ? '' : JSON.stringify(result.structuredContent));
  const bytes = Buffer.from(text);
  const cut = bytes.byteLength > maxTextBytes;
  return {
    text: cut ? new TextDecoder().decode(bytes.subarray(0, maxTextBytes), { stream: true }) : text,
    truncated: cut || blocks.length !== result.content.length,
  };
}

function toolListings(tools: Tool[]): McpToolListing[] {
  if (tools.length > maxTools) throw new Error('MCP tool count exceeded the bound');
  const names = new Set<string>();
  return tools.map(tool => {
    if (!toolName.test(tool.name) || names.has(tool.name) ||
      Buffer.byteLength(JSON.stringify(tool.inputSchema)) > maxSchemaBytes) throw new Error('Invalid MCP tool declaration');
    names.add(tool.name);
    const annotations: NonNullable<McpToolListing['annotations']> = {};
    for (const key of hintKeys) {
      const value = tool.annotations?.[key];
      if (typeof value === 'boolean') annotations[key] = value;
    }
    return { name: tool.name, inputSchema: tool.inputSchema,
      ...(tool.title ? { title: tool.title.slice(0, 120) } : {}),
      ...(tool.description ? { description: tool.description.slice(0, 1024) } : {}),
      ...(Object.keys(annotations).length ? { annotations } : {}) };
  });
}

export async function openMcpConnection(address: string, options: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<McpOpen> {
  const endpoint = parseEndpoint(address);
  if (!endpoint) return { kind: 'rejected', reason: 'endpoint' };
  const timeoutMs = options.timeoutMs ?? defaultTimeoutMs;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > maxTimeoutMs) return { kind: 'rejected', reason: 'configuration' };
  if (options.signal?.aborted) return { kind: 'rejected', reason: 'cancelled' };

  const { McpClient, StreamableHttpTransport } = await import('@earendil-works/pi-mcp');
  const client = new McpClient({ name: 'pi-pa', version: '1', protocolVersion: protocol,
    requestTimeoutMs: timeoutMs, connectTimeoutMs: timeoutMs });
  const lifetime = new AbortController();
  let active: Operation | undefined;
  let closing: Promise<void> | undefined;

  function operationScope(signal?: AbortSignal, responseBytesLeft = maxResponseBytes) {
    const deadline = AbortSignal.timeout(timeoutMs);
    const finished = new AbortController();
    return { deadline, responseBytesLeft,
      signal: AbortSignal.any([lifetime.signal, deadline, finished.signal, ...(signal ? [signal] : [])]),
      finish: () => finished.abort() };
  }

  function checkIdle(signal?: AbortSignal): UnavailableReason | undefined {
    if (lifetime.signal.aborted || client.connectionState !== 'connected') return 'closed';
    if (signal?.aborted) return 'cancelled';
    if (active) return 'busy';
  }

  const fetch: McpFetch = async (target, init) => {
    const operation = active;
    if (!operation || new URL(target).href !== endpoint.href || init?.method !== 'POST' || typeof init.body !== 'string') {
      throw new Error('MCP transport operation not allowed');
    }
    if (Buffer.byteLength(init.body) > maxRequestBytes) {
      if (operation.kind === 'call') operation.invalid = true;
      throw new Error('MCP request exceeded the byte limit');
    }
    const { method } = JSON.parse(init.body) as { method?: string };
    if (operation.kind === 'connect') {
      if (method === 'initialize' && !operation.initialized) operation.initialized = true;
      else if (method !== 'notifications/initialized' || client.protocolVersion !== protocol) {
        operation.incompatible = true;
        throw new Error('MCP protocol negotiation did not select the pinned version');
      }
    } else if (operation.kind === 'list') {
      if (method !== 'tools/list' || ++operation.pages > maxDiscoveryPages) throw new Error('MCP discovery request not allowed');
    } else if (method !== 'tools/call' || operation.dispatched) throw new Error('MCP tool replay or unsolicited request blocked');
    return sendHttp(endpoint, init, init.body, operation);
  };

  function close(): Promise<void> {
    if (closing) return closing;
    lifetime.abort();
    return closing = client.close();
  }

  const connecting: Operation = { ...operationScope(options.signal), kind: 'connect', initialized: false, incompatible: false };
  active = connecting;
  try {
    await client.connect(new StreamableHttpTransport({ url: endpoint, fetch, openGetStream: false,
      reconnect: { maxRetries: 0 }, maxMessageBytes: maxResponseBytes }));
    if (client.protocolVersion !== protocol) {
      connecting.incompatible = true;
      throw new Error('MCP protocol negotiation did not select the pinned version');
    }
    connecting.signal.throwIfAborted();
  } catch {
    const reason = connecting.incompatible ? 'protocol' : rejectReason(connecting);
    await close();
    return { kind: 'rejected', reason };
  } finally { connecting.finish(); active = undefined; }

  return { kind: 'ready', connection: {
    close,
    async listTools(signal) {
      const unavailable = checkIdle(signal);
      if (unavailable) return { kind: 'rejected', reason: unavailable };
      const operation: Operation = { ...operationScope(signal, maxDiscoveryBytes), kind: 'list', pages: 0 };
      active = operation;
      try { return { kind: 'listed', tools: toolListings(await client.listTools({ signal: operation.signal })) }; }
      catch { return { kind: 'rejected', reason: rejectReason(operation) }; }
      finally { operation.finish(); active = undefined; }
    },
    async callTool({ name, args, beforeDispatch, signal }) {
      const unavailable = checkIdle(signal);
      if (unavailable) return { kind: 'rejected', reason: unavailable };
      if (typeof name !== 'string' || !toolName.test(name) || !args || typeof args !== 'object' || Array.isArray(args)) {
        return { kind: 'rejected', reason: 'invalid_request' };
      }
      const operation: Operation = { ...operationScope(signal), kind: 'call', beforeDispatch, dispatched: false, denied: false, invalid: false };
      active = operation;
      try {
        const result = await client.callTool(name, args, { signal: operation.signal });
        return { kind: 'returned', isError: result.isError === true, ...resultText(result) };
      } catch {
        const reason = rejectReason(operation);
        if (operation.dispatched) {
          await close();
          return { kind: 'unknown', reason };
        }
        return { kind: 'rejected', reason: operation.denied ? 'denied' : operation.invalid ? 'invalid_request' : reason };
      } finally { operation.finish(); active = undefined; }
    },
  } };
}
