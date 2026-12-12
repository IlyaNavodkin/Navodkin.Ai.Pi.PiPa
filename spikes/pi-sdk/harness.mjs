// Общие помощники стенда: предохранитель от тупика, открытие SDK-сессии, RPC-путь.
import { spawn } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';

// Без предохранителя тупик в сценарии выглядит как зависание: Pi держит тело
// ответа до своего пятиминутного body-timeout. Стенд обязан падать быстро.
export function watchdog(ms, label) {
  const timer = setTimeout(() => {
    console.error(`FAIL: сценарий "${label}" не уложился в ${ms} мс — вероятен тупик ожидания.`);
    process.exit(2);
  }, ms);
  timer.unref?.();
  return () => clearTimeout(timer);
}

export function messageText(content) {
  if (typeof content === 'string') return content;
  return Array.isArray(content) ? content.map((part) => (part?.type === 'text' ? part.text : '')).join('') : '';
}

// Один и тот же набор опций, что даёт RPC-путь: без встроенного промпта Pi,
// без автообнаружения расширений, скиллов, шаблонов, тем и файлов контекста.
export async function openSdkSession({ cwd, agentDir, tools, sessionDir, transcript, extensionPaths = [] }) {
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const { createAgentSession, DefaultResourceLoader, SettingsManager, SessionManager } =
    await import('@earendil-works/pi-coding-agent');
  await mkdir(cwd, { recursive: true });
  const settingsManager = SettingsManager.create(cwd, agentDir);
  const resourceLoader = new DefaultResourceLoader({
    cwd, agentDir, settingsManager,
    noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
    systemPrompt: '', appendSystemPrompt: [''],
    additionalExtensionPaths: extensionPaths,
  });
  await resourceLoader.reload();
  const sessionManager = transcript
    ? SessionManager.open(transcript, sessionDir)
    : SessionManager.create(cwd, sessionDir);
  const started = Date.now();
  const result = await createAgentSession({ cwd, agentDir, resourceLoader, settingsManager, sessionManager, tools });
  return { ...result, sessionManager, createMs: Date.now() - started };
}

// Тот же RPC-путь, что у приложения: нужен для сравнения с SDK-сессией.
export function startRpc({ cwd, environment, sessionDir, tools = 'read', appendSystemPrompt = '' }) {
  const entry = resolve('node_modules/@earendil-works/pi-coding-agent/dist/bundle/rpc-entry.js');
  const child = spawn(process.execPath, [
    entry, '--offline', '--session-dir', sessionDir, '--no-extensions', '--no-mcp', '--no-skills',
    '--no-prompt-templates', '--no-themes', '--no-context-files', '--no-approve', '--tools', tools,
    '--system-prompt', '', '--append-system-prompt', appendSystemPrompt,
  ], { cwd, env: environment, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  child.stderr.resume();
  const pending = new Map();
  const records = [];
  const activity = new EventEmitter();
  let buffer = '';
  let nextId = 0;
  const newline = String.fromCharCode(10);
  child.stdout.setEncoding('utf8').on('data', (part) => {
    buffer += part;
    let end;
    while ((end = buffer.indexOf(newline)) >= 0) {
      const record = JSON.parse(buffer.slice(0, end));
      buffer = buffer.slice(end + 1);
      if (record.type === 'response' && record.id && pending.has(record.id)) {
        pending.get(record.id)(record);
        pending.delete(record.id);
      } else records.push(record);
      activity.emit('record');
    }
  });
  const exited = once(child, 'close');
  void exited.catch(() => {});
  return {
    send(type, extra = {}) {
      const id = `rpc-${++nextId}`;
      const reply = new Promise((resolveReply) => pending.set(id, resolveReply));
      child.stdin.write(`${JSON.stringify({ id, type, ...extra })}${newline}`);
      return reply;
    },
    async waitFor(predicate) {
      for (;;) {
        const found = records.find(predicate);
        if (found) return found;
        await once(activity, 'record', { signal: AbortSignal.timeout(60_000) });
      }
    },
    async close() {
      child.stdin.end();
      const timer = setTimeout(() => child.kill(), 5000);
      try { await exited; } finally { clearTimeout(timer); }
    },
  };
}