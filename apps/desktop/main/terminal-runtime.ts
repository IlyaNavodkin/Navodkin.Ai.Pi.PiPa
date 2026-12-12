import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import type { TerminalCommand, TerminalEvent, TerminalResult, TerminalState } from '../../../packages/contracts/terminal'

export const MAX_TERMINAL_REPLAY_BYTES = 256 * 1024
const MAX_ACTIVE = 4
const MAX_RETAINED = 8
const MAX_PENDING_INPUT = 256 * 1024
const START_MS = 8_000
const STOP_MS = 2_500
const CONFIRM_KILL_MS = 1_500
const OUTPUT_INTERVAL_MS = 16
const readyLine = Buffer.from('READY\n')

type LaunchTerminal = (cwd: string, cols: number, rows: number) => ChildProcessWithoutNullStreams
type Start = Extract<TerminalCommand, { type: 'start' }>
type Rejection = Extract<TerminalResult, { kind: 'rejected' }>['reason']

interface Session {
  state: TerminalState
  child: ChildProcessWithoutNullStreams
  chunks: Buffer[]
  size: number
  end: number
  sent: number
  ready: boolean
  closed: boolean
  stop?: 'requested' | 'failure'
  startupTimer?: ReturnType<typeof setTimeout>
  stopTimer?: ReturnType<typeof setTimeout>
  outputTimer?: ReturnType<typeof setTimeout>
  started: Promise<void>
  settleStart(): void
  stopped: Promise<void>
  settleStop(): void
}

function launchTerminal(cwd: string, cols: number, rows: number) {
  if (process.platform !== 'win32') throw new Error('Windows ConPTY unavailable')
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(?:ELECTRON_RUN_AS_NODE$|PIPA_)/i.test(key)))
  return spawn(join(__dirname, '../../../packages/core/native/terminal-runner.exe'), [String(cols), String(rows)], {
    cwd, env, shell: false, windowsHide: true,
  })
}

function reject(reason: Rejection): TerminalResult { return { kind: 'rejected', reason } }

function frame(type: 'I' | 'R' | 'Q', payload = Buffer.alloc(0)) {
  const header = Buffer.alloc(5)
  header[0] = type.charCodeAt(0)
  header.writeUInt32LE(payload.length, 1)
  return Buffer.concat([header, payload])
}

function tail(session: Session, offset: number): Uint8Array {
  let skip = offset - (session.end - session.size)
  const parts: Buffer[] = []
  for (const chunk of session.chunks) {
    if (skip < chunk.length) parts.push(chunk.subarray(skip))
    skip = Math.max(0, skip - chunk.length)
  }
  return Uint8Array.from(Buffer.concat(parts))
}

function snapshot(session?: Session): TerminalResult {
  if (!session) return { kind: 'snapshot', state: null, offset: 0, data: new Uint8Array() }
  const offset = session.end - session.size
  return { kind: 'snapshot', state: session.state, offset, data: tail(session, offset) }
}

export class TerminalRuntime {
  private readonly sessions = new Map<string, Session>()
  private readonly starting = new Map<string, Promise<TerminalResult>>()
  private closing?: Promise<void>

  constructor(private readonly resolveProject: (projectId: string) => Promise<string>,
    private readonly publish: (event: TerminalEvent) => void, private readonly launch: LaunchTerminal = launchTerminal) {}

  handle(command: TerminalCommand): TerminalResult | Promise<TerminalResult> {
    if (this.closing) return reject('unavailable')
    const session = this.sessions.get(command.projectId)
    if (command.type === 'snapshot') return snapshot(session)
    if (command.type === 'start') return this.start(command)
    if (!session || session.state.sessionId !== command.sessionId) return reject('stale')
    if (command.type === 'stop') {
      this.stop(session, 'requested')
      return { kind: 'state', state: session.state }
    }
    if (session.state.status !== 'running' || !session.child.stdin.writable) return reject('stale')
    if (command.type === 'write') return this.send(session, frame('I', Buffer.from(command.data)))
    const size = Buffer.alloc(4)
    size.writeUInt16LE(command.cols)
    size.writeUInt16LE(command.rows, 2)
    return this.send(session, frame('R', size))
  }

  close(): Promise<void> {
    this.closing ??= Promise.resolve().then(async () => {
      for (const session of this.sessions.values()) this.stop(session, 'requested')
      await Promise.allSettled([...this.sessions.values()].map(session => session.stopped))
    })
    return this.closing
  }

  private start(command: Start): TerminalResult | Promise<TerminalResult> {
    const { projectId } = command
    const pending = this.starting.get(projectId)
    if (pending) return pending
    const existing = this.sessions.get(projectId)
    if (existing && !existing.closed) return snapshot(existing)
    const active = [...this.sessions.values()].filter(session => !session.closed && !this.starting.has(session.state.projectId)).length
    if (active + this.starting.size >= MAX_ACTIVE) return reject('busy')
    const start = this.open(command).finally(() => { this.starting.delete(projectId) })
    this.starting.set(projectId, start)
    return start
  }

  private async open({ projectId, cols, rows }: Start): Promise<TerminalResult> {
    let cwd: string
    try { cwd = await this.resolveProject(projectId) }
    catch { return reject('project_unavailable') }
    if (this.closing) return reject('unavailable')
    let child: ChildProcessWithoutNullStreams
    try { child = this.launch(cwd, cols, rows) }
    catch { return reject('unavailable') }
    const started = Promise.withResolvers<void>()
    const stopped = Promise.withResolvers<void>()
    const session: Session = { state: { projectId, sessionId: randomUUID(), status: 'starting' }, child, chunks: [],
      size: 0, end: 0, sent: 0, ready: false, closed: false,
      started: started.promise, settleStart: started.resolve, stopped: stopped.promise, settleStop: stopped.resolve }
    this.sessions.delete(projectId)
    this.sessions.set(projectId, session)
    for (const [id, item] of this.sessions) {
      if (this.sessions.size <= MAX_RETAINED) break
      if (item.closed) this.sessions.delete(id)
    }
    let control = Buffer.alloc(0)
    child.stderr.on('data', (data: Buffer) => {
      if (session.ready || session.stop) return
      if (control.length + data.length > readyLine.length) { this.stop(session, 'failure'); return }
      control = Buffer.concat([control, data])
      if (!readyLine.subarray(0, control.length).equals(control)) { this.stop(session, 'failure'); return }
      if (control.length !== readyLine.length) return
      session.ready = true
      clearTimeout(session.startupTimer)
      this.state(session, 'running')
      session.settleStart()
    })
    child.stdout.on('data', (data: Buffer) => this.record(session, data))
    child.stdout.on('error', () => this.stop(session, 'failure'))
    child.stderr.on('error', () => this.stop(session, 'failure'))
    child.stdin.on('error', () => this.stop(session, 'failure'))
    child.on('error', () => this.stop(session, 'failure'))
    child.once('close', (code: number | null) => this.finished(session, code))
    session.startupTimer = setTimeout(() => this.stop(session, 'failure'), START_MS)
    this.publish({ kind: 'state', state: session.state })
    await session.started
    return snapshot(session)
  }

  private state(session: Session, status: TerminalState['status'], exitCode?: number) {
    session.state = { projectId: session.state.projectId, sessionId: session.state.sessionId, status,
      ...(exitCode !== undefined ? { exitCode } : {}) }
    this.publish({ kind: 'state', state: session.state })
  }

  private record(session: Session, data: Buffer) {
    if (session.closed || !data.length) return
    const chunk = data.length > MAX_TERMINAL_REPLAY_BYTES ? Buffer.from(data.subarray(-MAX_TERMINAL_REPLAY_BYTES)) : data
    session.chunks.push(chunk)
    session.end += data.length
    session.size += chunk.length
    while (session.size > MAX_TERMINAL_REPLAY_BYTES) {
      const first = session.chunks[0]
      const drop = Math.min(first.length, session.size - MAX_TERMINAL_REPLAY_BYTES)
      if (drop === first.length) session.chunks.shift()
      else session.chunks[0] = first.subarray(drop)
      session.size -= drop
    }
    if (session.chunks.length > 256) session.chunks = [Buffer.concat(session.chunks)]
    session.outputTimer ??= setTimeout(() => this.flush(session), OUTPUT_INTERVAL_MS)
  }

  private flush(session: Session) {
    clearTimeout(session.outputTimer)
    session.outputTimer = undefined
    const offset = Math.max(session.sent, session.end - session.size)
    if (offset >= session.end) return
    session.sent = session.end
    this.publish({ kind: 'output', projectId: session.state.projectId, sessionId: session.state.sessionId,
      offset, data: tail(session, offset) })
  }

  private send(session: Session, bytes: Buffer): TerminalResult {
    const input = session.child.stdin
    if (input.writableLength + bytes.length > MAX_PENDING_INPUT) return reject('backpressure')
    input.write(bytes)
    return { kind: 'accepted' }
  }

  private stop(session: Session, reason: 'requested' | 'failure') {
    if (session.closed || session.stop) return
    session.stop = reason
    clearTimeout(session.startupTimer)
    this.state(session, 'stopping')
    if (session.child.stdin.writable) session.child.stdin.end(frame('Q'))
    session.stopTimer = setTimeout(() => {
      session.child.kill()
      session.stopTimer = setTimeout(() => {
        this.flush(session)
        this.state(session, 'unknown')
        session.settleStart()
        session.settleStop()
      }, CONFIRM_KILL_MS)
    }, STOP_MS)
  }

  private finished(session: Session, code: number | null) {
    session.closed = true
    clearTimeout(session.startupTimer)
    clearTimeout(session.stopTimer)
    this.flush(session)
    if (session.stop === 'requested') this.state(session, 'stopped')
    else if (!session.ready || session.stop === 'failure') this.state(session, 'failed')
    else if (code === null) this.state(session, 'unknown')
    else this.state(session, 'exited', code)
    session.settleStart()
    session.settleStop()
  }
}
