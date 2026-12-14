import { randomBytes, randomUUID } from 'node:crypto';
import { chmodSync, lstatSync, mkdtempSync, rmdirSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { SUBAGENT_TOOL_ID } from '../pi-adapter/src/subagent-channel';
import { isMcpPipeRequest, MAX_MCP_PIPE_REPLY_BYTES, MAX_MCP_PIPE_REQUEST_BYTES, MAX_MCP_TOOL_TEXT_BYTES,
  MCP_PIPE_TIMEOUT_MS, mcpExtensionEnv, readMcpExtensionEnv, type McpBrokerOutcome, type McpBrokerReply,
  type McpConnectionOptions, type McpPipeRequest, type McpToolDefinition } from '../pi-adapter/src/mcp-channel';

export type McpInvocation = Omit<McpPipeRequest, 'token'>;

export interface McpPipeScope {
  tools: readonly McpToolDefinition[];
  delegation?: true;
  signal?: AbortSignal;
  invoke(request: McpInvocation, peer: AbortSignal): Promise<McpBrokerOutcome>;
}

export interface McpPipeLease {
  connection: McpConnectionOptions;
  release(): void;
  /** Resolves after release and completion of the last accepted invocation. */
  settled: Promise<void>;
}

export interface McpPipe {
  authorize(scope: McpPipeScope): Promise<McpPipeLease>;
  close(): Promise<void>;
}

type Lease = {
  tools: ReadonlySet<string>;
  invoke: McpPipeScope['invoke'];
  peers: Set<() => void>;
  delegation: boolean;
  invoking: number;
  release(): void;
  finish(): void;
};

const MAX_SOCKETS = 32;
const MAX_INVOKES = 8;
const READ_TIMEOUT_MS = 4_000;
const INVOKE_TIMEOUT_MS = MCP_PIPE_TIMEOUT_MS - 2_000;
const FLUSH_TIMEOUT_MS = 750;
const unavailable = 'Канал MCP недоступен.';
const refused = JSON.stringify({ ok: false, error: 'Доступ к инструменту MCP отклонён.' } satisfies McpBrokerReply) + '\n';

function parseRequest(line: Buffer): McpPipeRequest | undefined {
  try {
    const request: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(line));
    if (isMcpPipeRequest(request)) return request;
  } catch { /* Invalid front-end frame. */ }
}

function encodeResult(result: McpBrokerOutcome): string | undefined {
  let value: McpBrokerOutcome;
  if (result.kind === 'returned' && typeof result.isError === 'boolean' && typeof result.truncated === 'boolean' &&
      typeof result.text === 'string' && Buffer.byteLength(result.text) <= MAX_MCP_TOOL_TEXT_BYTES) {
    value = { kind: 'returned', isError: result.isError, text: result.text, truncated: result.truncated };
  } else if (result.kind === 'unknown' || result.kind === 'rejected') {
    value = { kind: result.kind, reason: 'broker' };
  } else return;
  const frame = JSON.stringify({ ok: true, result: value } satisfies McpBrokerReply) + '\n';
  return Buffer.byteLength(frame) <= MAX_MCP_PIPE_REPLY_BYTES ? frame : undefined;
}

export function createMcpPipe(): McpPipe {
  let endpoint = `\\\\.\\pipe\\pipa-mcp-${randomUUID()}`;
  let privateDir: string | undefined;
  const leases = new Map<string, Lease>();
  const sockets = new Set<Socket>();
  const pending = new Set<Promise<void>>();
  const server = createServer({ allowHalfOpen: true }, accept);
  // Limit unverified connections and ordinary MCP calls independently of authorised children.
  let childSockets = 0;
  let mcpInvocations = 0;
  server.on('error', () => { void close(); });
  let starting: Promise<void> | undefined;
  let closing: Promise<void> | undefined;
  let closed = false;

  function listen(): Promise<void> {
    return starting ??= new Promise((resolve, reject) => {
      function onListening() {
        server.off('error', onError);
        if (privateDir) {
          try {
            const socket = lstatSync(endpoint);
            if (!socket.isSocket() || socket.uid !== process.getuid?.()) throw new Error(unavailable);
            chmodSync(endpoint, 0o600);
          } catch { onError(); return; }
        }
        resolve();
      }
      function onError() {
        server.off('listening', onListening);
        server.off('error', onError);
        reject(new Error(unavailable));
      }
      server.once('listening', onListening);
      server.once('error', onError);
      try {
        if (process.platform === 'darwin') {
          // macOS TMPDIR can exceed the Unix socket path limit.
          privateDir = mkdtempSync('/tmp/pipa-subagent-');
          const dir = lstatSync(privateDir);
          if (!dir.isDirectory() || dir.uid !== process.getuid?.() || (dir.mode & 0o777) !== 0o700) throw new Error(unavailable);
          endpoint = privateDir + '/delegate.sock';
        }
        server.listen({ path: endpoint, readableAll: false, writableAll: false });
      }
      catch { onError(); }
    });
  }

  async function authorize(scope: McpPipeScope): Promise<McpPipeLease> {
    const macDelegation = process.platform === 'darwin' && scope.delegation === true &&
      scope.tools.length === 1 && scope.tools[0].id === SUBAGENT_TOOL_ID;
    if (closed || (process.platform !== 'win32' && !macDelegation)) throw new Error(unavailable);
    scope.signal?.throwIfAborted();
    try { await listen(); }
    catch (error) { await close(); throw error; }
    scope.signal?.throwIfAborted();
    if (closed) throw new Error(unavailable);
    const token = randomBytes(32).toString('base64url');
    const connection = readMcpExtensionEnv(mcpExtensionEnv({ endpoint, token, tools: scope.tools }));
    if (!connection) throw new Error(unavailable);

    const settled = Promise.withResolvers<void>();
    const lease: Lease = {
      tools: new Set(connection.tools.map(tool => tool.id)),
      invoke: scope.invoke,
      peers: new Set(),
      delegation: !!scope.delegation,
      invoking: 0,
      finish() { if (!leases.has(token) && !lease.invoking) settled.resolve(); },
      release() {
        if (!leases.delete(token)) return;
        scope.signal?.removeEventListener('abort', lease.release);
        for (const drop of lease.peers) drop();
        lease.finish();
      },
    };
    leases.set(token, lease);
    scope.signal?.addEventListener('abort', lease.release, { once: true });
    return { connection, release: lease.release, settled: settled.promise };
  }

  function accept(socket: Socket): void {
    if (closed || sockets.size - childSockets >= MAX_SOCKETS) { socket.destroy(); return; }
    sockets.add(socket);
    const fragments: Buffer[] = [];
    const peer = new AbortController();
    let bytes = 0;
    let state: 'reading' | 'invoking' | 'replying' = 'reading';
    let timeout = setTimeout(drop, READ_TIMEOUT_MS);

    function drop() {
      peer.abort();
      socket.destroy();
    }

    function respond(frame: string) {
      if (socket.destroyed || peer.signal.aborted) return;
      state = 'replying';
      clearTimeout(timeout);
      timeout = setTimeout(drop, FLUSH_TIMEOUT_MS);
      socket.end(frame);
    }

    function invoke({ token, ...operation }: McpPipeRequest) {
      const lease = leases.get(token);
      if (closed || !lease || !lease.tools.has(operation.toolId) || (!lease.delegation && (lease.invoking || mcpInvocations >= MAX_INVOKES))) {
        return respond(refused);
      }
      state = 'invoking';
      lease.invoking++;
      if (lease.delegation) {
        childSockets++;
        socket.once('close', () => { childSockets--; });
      } else mcpInvocations++;
      lease.peers.add(drop);
      socket.once('close', () => lease.peers.delete(drop));
      clearTimeout(timeout);
      timeout = setTimeout(drop, INVOKE_TIMEOUT_MS);
      const task = Promise.resolve().then(async () => {
        if (peer.signal.aborted) return;
        try {
          const result = await lease.invoke(operation, peer.signal);
          if (peer.signal.aborted || closed || leases.get(token) !== lease) return;
          const frame = encodeResult(result);
          if (frame === undefined) drop();
          else respond(frame);
        } catch { drop(); }
      }).finally(() => {
        lease.invoking--;
        if (!lease.delegation) mcpInvocations--;
        pending.delete(task);
        lease.finish();
      });
      pending.add(task);
    }

    socket.once('error', drop);
    socket.once('close', () => {
      clearTimeout(timeout);
      peer.abort();
      sockets.delete(socket);
    });
    // The client keeps its write side open until it has the single reply.
    socket.once('end', () => { if (state !== 'replying') drop(); });
    socket.on('data', (part: Buffer) => {
      if (state !== 'reading') { drop(); return; }
      bytes += part.byteLength;
      const newline = part.indexOf(10);
      if (bytes > MAX_MCP_PIPE_REQUEST_BYTES || (newline !== -1 && newline !== part.byteLength - 1)) {
        respond(refused);
        return;
      }
      if (newline === -1) { fragments.push(part); return; }
      fragments.push(part.subarray(0, newline));
      const parsed = parseRequest(Buffer.concat(fragments, bytes - 1));
      fragments.length = 0;
      if (!parsed) respond(refused);
      else invoke(parsed);
    });
  }

  function close(): Promise<void> {
    if (closing) return closing;
    closed = true;
    closing = Promise.resolve().then(async () => {
      for (const lease of leases.values()) lease.release();
      for (const socket of sockets) socket.destroy();
      await starting?.catch(() => undefined);
      if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
      // libuv unlinks its socket. Only remove the empty directory we created.
      if (privateDir) { try { rmdirSync(privateDir); } catch { /* Leave unexpected entries alone. */ } }
      await Promise.all(pending);
    });
    return closing;
  }

  return { authorize, close };
}
