import { spawn } from 'node:child_process';
import { realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { isWorkflowExecutableCheck, isWorkflowExecutablePath, type WorkflowExecutableCheck } from '../contracts/workflow';

export interface WorkflowCheckIdentity extends WorkflowExecutableCheck {
  cwd: string;
  sha256: string;
}

interface WorkflowCheckOutput {
  stdout?: string;
  stderr?: string;
  stdoutTruncated?: boolean;
  stderrTruncated?: boolean;
}

type BlockedReason = 'unavailable' | 'invalid_configuration' | 'identity_changed' | 'launch_denied' | 'cancelled_before_start';
type UnknownReason = 'timeout' | 'cancelled' | 'lost';

export type WorkflowCheckOutcome = WorkflowCheckOutput & (
  | { kind: 'exited'; exitCode: number }
  | { kind: 'blocked'; reason: BlockedReason }
  | { kind: 'unknown'; reason: UnknownReason }
);

export interface WorkflowCheckRunner {
  prepare(projectRoot: string, spec: WorkflowExecutableCheck, signal?: AbortSignal): Promise<WorkflowCheckIdentity>;
  run(identity: WorkflowCheckIdentity, signal?: AbortSignal): Promise<WorkflowCheckOutcome>;
}

export const workflowCheckExecutable = join(__dirname, 'native', 'workflow-check-runner.exe');
const maxOutputBytes = 64 * 1024;
const maxProtocolBytes = 4 * maxOutputBytes + 4096;
const prepareDeadlineMs = 15_000;
const deadlineAllowanceMs = 15_000;
const cancelGraceMs = 2_500;
const forceGraceMs = 1_000;
const digest = /^[a-f0-9]{64}$/;
const localDirectory = /^[a-z]:[\\/][^<>:"|?*\x00-\x1f]*$/i;

const blockedText: Record<BlockedReason, string> = {
  unavailable: 'Исполнитель проверок недоступен. Соберите его командой npm run build:workflow-check.',
  invalid_configuration: 'Проверьте путь, аргументы и время исполняемой проверки.',
  identity_changed: 'Исполняемый файл или папка изменились либо недоступны.',
  launch_denied: 'Windows не разрешила запуск исполняемой проверки.',
  cancelled_before_start: 'Проверка отменена до запуска.',
};

function isBlockedReason(value: unknown): value is BlockedReason {
  return typeof value === 'string' && Object.hasOwn(blockedText, value);
}

function validDirectory(value: string): boolean {
  return value.length <= 2048 && localDirectory.test(value);
}

function runnerEnvironment(): NodeJS.ProcessEnv {
  const keys = new Set(['SYSTEMROOT', 'SYSTEMDRIVE', 'WINDIR', 'TEMP', 'TMP']);
  return Object.fromEntries(Object.entries(process.env).filter(([key]) => keys.has(key.toUpperCase())));
}

type NativeInvocation =
  | { kind: 'frame'; code: number | null; frame: Record<string, unknown> }
  | { kind: 'blocked'; reason: BlockedReason }
  | { kind: 'unknown' };

function readFrame(chunks: Buffer[]): Record<string, unknown> | undefined {
  const text = Buffer.concat(chunks).toString('utf8');
  if (!/^\{[^\r\n]*\}\r?\n$/.test(text)) return;
  try {
    const value: unknown = JSON.parse(text);
    if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch { /* An incomplete or malformed result cannot confirm execution. */ }
}

function invoke(args: string[], deadline: number, signal?: AbortSignal): Promise<NativeInvocation> {
  if (process.platform !== 'win32') return Promise.resolve({ kind: 'blocked', reason: 'unavailable' });
  if (signal?.aborted) return Promise.resolve({ kind: 'blocked', reason: 'cancelled_before_start' });
  return new Promise(resolve => {
    const child = spawn(workflowCheckExecutable, args, {
      shell: false, windowsHide: true, env: runnerEnvironment(), stdio: ['pipe', 'pipe', 'pipe'],
    });
    const chunks: Buffer[] = [];
    let bytes = 0;
    let overflow = false;
    let failure: NodeJS.ErrnoException | undefined;
    let finished = false;
    let stopTimer: NodeJS.Timeout | undefined;
    let forceTimer: NodeJS.Timeout | undefined;

    function finish(result: NativeInvocation) {
      if (finished) return;
      finished = true;
      clearTimeout(watchdog);
      clearTimeout(stopTimer);
      clearTimeout(forceTimer);
      signal?.removeEventListener('abort', requestStop);
      child.stdin.destroy();
      resolve(result);
    }

    function requestStop() {
      if (finished || stopTimer) return;
      child.stdin.write('C');
      stopTimer = setTimeout(() => {
        child.kill();
        forceTimer = setTimeout(() => {
          child.stdout.destroy();
          child.stderr.destroy();
          finish({ kind: 'unknown' });
        }, forceGraceMs);
      }, cancelGraceMs);
    }

    const watchdog = setTimeout(requestStop, deadline);
    child.stdin.on('error', () => undefined);
    child.stderr.resume();
    child.on('error', (error: NodeJS.ErrnoException) => { failure = error; });
    child.stdout.on('data', (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes <= maxProtocolBytes) chunks.push(chunk);
      else {
        overflow = true;
        requestStop();
      }
    });
    child.once('close', (code, terminated) => {
      if (failure && child.pid === undefined) {
        finish({ kind: 'blocked', reason: failure.code === 'ENOENT' ? 'unavailable' : 'launch_denied' });
        return;
      }
      const frame = !failure && !terminated && !overflow && readFrame(chunks);
      finish(frame ? { kind: 'frame', code, frame } : { kind: 'unknown' });
    });
    signal?.addEventListener('abort', requestStop, { once: true });
    if (signal?.aborted) requestStop();
  });
}

function decodeOutput(hex: unknown, truncated: unknown): { text: string; truncated: boolean } | undefined {
  if (typeof hex !== 'string' || hex.length > maxOutputBytes * 2 || !/^(?:[a-f0-9]{2})*$/.test(hex) ||
      typeof truncated !== 'boolean') return;
  const decoder = new TextDecoder();
  const text = decoder.decode(Buffer.from(hex, 'hex'), { stream: truncated });
  const bytes = Buffer.from(text);
  return bytes.length <= maxOutputBytes ? { text, truncated }
    : { text: new TextDecoder().decode(bytes.subarray(0, maxOutputBytes), { stream: true }), truncated: true };
}

function output(frame: Record<string, unknown>): WorkflowCheckOutput | undefined {
  const stdout = decodeOutput(frame.stdoutHex, frame.stdoutTruncated);
  const stderr = decodeOutput(frame.stderrHex, frame.stderrTruncated);
  if (!stdout || !stderr) return;
  return { stdout: stdout.text, stderr: stderr.text, stdoutTruncated: stdout.truncated, stderrTruncated: stderr.truncated };
}

function blockedFrame(result: NativeInvocation): BlockedReason | undefined {
  if (result.kind === 'blocked') return result.reason;
  if (result.kind === 'frame' && result.code === 1 && result.frame.outcome === 'failed_before_start' &&
      isBlockedReason(result.frame.reason)) return result.frame.reason;
}

async function prepare(projectRoot: string, spec: WorkflowExecutableCheck, signal?: AbortSignal): Promise<WorkflowCheckIdentity> {
  if (process.platform !== 'win32') throw new Error(blockedText.unavailable);
  if (signal?.aborted) throw new Error(blockedText.cancelled_before_start);
  if (!isWorkflowExecutableCheck(spec) || !isWorkflowExecutablePath(spec.executable) || !validDirectory(projectRoot)) {
    throw new Error(blockedText.invalid_configuration);
  }
  const args = [...spec.args];
  const timeoutMs = spec.timeoutMs;
  const [cwd, executable] = await Promise.all([realpath(projectRoot), realpath(spec.executable)]).catch(() => {
    throw new Error(blockedText.identity_changed);
  });
  if (!validDirectory(cwd) || !isWorkflowExecutableCheck({ executable, args, timeoutMs }) || !isWorkflowExecutablePath(executable)) {
    throw new Error(blockedText.invalid_configuration);
  }
  const result = await invoke(['prepare', cwd, executable], prepareDeadlineMs, signal);
  if (result.kind === 'frame' && result.code === 0 && result.frame.outcome === 'prepared' &&
      typeof result.frame.sha256 === 'string' && digest.test(result.frame.sha256)) {
    return { executable, args, cwd, timeoutMs, sha256: result.frame.sha256 };
  }
  const blocked = blockedFrame(result);
  throw new Error(blocked ? blockedText[blocked] : 'Не удалось подтвердить исполняемый файл проверки.');
}

async function run(identity: WorkflowCheckIdentity, signal?: AbortSignal): Promise<WorkflowCheckOutcome> {
  if (!isWorkflowExecutableCheck(identity) || !isWorkflowExecutablePath(identity.executable) ||
      typeof identity.cwd !== 'string' || !validDirectory(identity.cwd) ||
      typeof identity.sha256 !== 'string' || !digest.test(identity.sha256)) {
    return { kind: 'blocked', reason: 'invalid_configuration' };
  }
  const { executable, cwd, sha256, timeoutMs, args } = identity;
  const result = await invoke(['run', String(timeoutMs), cwd, executable, sha256, ...args], timeoutMs + deadlineAllowanceMs, signal);
  const blocked = blockedFrame(result);
  if (blocked) return { kind: 'blocked', reason: blocked };
  if (result.kind !== 'frame') return { kind: 'unknown', reason: 'lost' };
  const { frame, code } = result;
  const capture = output(frame);
  if (code === 0 && frame.treeExited === true && capture) {
    if (frame.outcome === 'exited' && typeof frame.exitCode === 'number' && Number.isSafeInteger(frame.exitCode) &&
        frame.exitCode >= 0 && frame.exitCode <= 0xffffffff) return { kind: 'exited', exitCode: frame.exitCode, ...capture };
    if (frame.exitCode === null && frame.outcome === 'timed_out') return { kind: 'unknown', reason: 'timeout', ...capture };
    if (frame.exitCode === null && frame.outcome === 'cancelled') return { kind: 'unknown', reason: 'cancelled', ...capture };
  }
  return { kind: 'unknown', reason: 'lost', ...capture };
}

export const workflowCheckRunner: WorkflowCheckRunner = { prepare, run };
