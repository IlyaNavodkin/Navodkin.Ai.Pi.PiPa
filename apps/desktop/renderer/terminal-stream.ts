import type { TerminalCommand, TerminalEvent, TerminalResult, TerminalState } from '../../../packages/contracts/terminal'

interface TerminalBridge {
  terminal(command: TerminalCommand): Promise<TerminalResult>
  onTerminalEvent(listener: (event: TerminalEvent) => void): () => void
}

interface TerminalDisplay {
  state(state: TerminalState | null): void
  replay(data: Uint8Array, reset: boolean, truncated: boolean): void
  output(data: Uint8Array): void
  unavailable(): void
}

const stateOrder: Record<TerminalState['status'], number> = {
  starting: 0, running: 1, stopping: 2, unknown: 3, exited: 4, stopped: 4, failed: 4,
}
const bufferBytes = 256 * 1024
const bufferEvents = 512

// Offsets are bytes so multi-byte native output can be split across IPC frames.
export function terminalDelta(next: number, offset: number, data: Uint8Array): Uint8Array | undefined {
  if (offset > next) return undefined
  return data.subarray(Math.min(data.length, next - offset))
}

export function attachTerminalStream(projectId: string, bridge: TerminalBridge, display: TerminalDisplay) {
  let state: TerminalState | null = null
  let cursor = 0
  let synchronized = false
  let connected = true
  let reading = false
  let needsRefresh = false
  let refreshTimer: ReturnType<typeof setTimeout> | undefined
  let events: TerminalEvent[] = []
  let bytes = 0

  function applyState(value: TerminalState | null) {
    if (value && state?.sessionId === value.sessionId && stateOrder[value.status] < stateOrder[state.status]) return
    state = value
    display.state(value)
  }

  function scheduleRefresh() {
    if (refreshTimer === undefined && connected) {
      refreshTimer = setTimeout(() => {
        refreshTimer = undefined
        void refresh()
      }, 45)
    }
  }

  function apply(event: TerminalEvent): boolean {
    const id = event.kind === 'state' ? event.state.sessionId : event.sessionId
    if (!state || id !== state.sessionId) return false
    if (event.kind === 'state') {
      applyState(event.state)
      return true
    }
    const data = terminalDelta(cursor, event.offset, event.data)
    if (data === undefined) return false
    if (data.length) {
      cursor += data.length
      display.output(data)
    }
    return true
  }

  function onEvent(event: TerminalEvent) {
    if (!connected || (event.kind === 'state' ? event.state.projectId : event.projectId) !== projectId) return
    if (!reading && synchronized) {
      if (!apply(event)) scheduleRefresh()
      return
    }
    const length = event.kind === 'output' ? event.data.length : 0
    if (events.length >= bufferEvents || bytes + length > bufferBytes) {
      events = []
      bytes = 0
      needsRefresh = true
    } else {
      events.push(event)
      bytes += length
    }
  }

  async function refresh() {
    if (!connected) return
    if (reading) {
      needsRefresh = true
      return
    }
    reading = true
    let recover = false
    try {
      const current = await bridge.terminal({ type: 'snapshot', projectId })
      if (!connected) return
      if (current.kind !== 'snapshot' || (current.state && current.state.projectId !== projectId)) {
        synchronized = false
        display.unavailable()
        return
      }
      const reset = !synchronized || current.state?.sessionId !== state?.sessionId || current.offset > cursor
      if (reset) cursor = current.offset
      const history = terminalDelta(cursor, current.offset, current.data)!
      cursor += history.length
      if (reset || history.length) display.replay(history, reset, reset && current.offset > 0)
      applyState(current.state)
      synchronized = true
      // The reply may overlap the events received while waiting. Merge only the
      // remaining contiguous bytes and re-read on an unseen session or a gap.
      for (const event of events) if (!apply(event)) recover = true
      if (needsRefresh || recover) scheduleRefresh()
    } catch {
      if (connected) {
        synchronized = false
        display.unavailable()
      }
    } finally {
      events = []
      bytes = 0
      needsRefresh = false
      reading = false
    }
  }

  const unsubscribe = bridge.onTerminalEvent(onEvent)
  void refresh()
  return {
    refresh,
    close() {
      connected = false
      unsubscribe()
      clearTimeout(refreshTimer)
      events = []
      bytes = 0
    },
  }
}
