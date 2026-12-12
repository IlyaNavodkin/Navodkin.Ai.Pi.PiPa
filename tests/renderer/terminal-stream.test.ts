import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import test from 'node:test'
import type { TerminalCommand, TerminalEvent, TerminalResult, TerminalState } from '../../packages/contracts/terminal'
import { attachTerminalStream, terminalDelta } from '../../apps/desktop/renderer/terminal-stream'

const projectId = 'project'
const running: TerminalState = { projectId, sessionId: 'session', status: 'running' }
const stopped: TerminalState = { ...running, status: 'stopped' }
const output = (offset: number, data: Uint8Array, scope = running): TerminalEvent =>
  ({ kind: 'output', projectId: scope.projectId, sessionId: scope.sessionId, offset, data })
const state = (value: TerminalState): TerminalEvent => ({ kind: 'state', state: value })
const snapshot = (value: TerminalState | null, offset: number, data: Uint8Array): TerminalResult =>
  ({ kind: 'snapshot', state: value, offset, data })
const encode = (text: string) => new TextEncoder().encode(text)

function fixture() {
  const pending: Array<(value: TerminalResult) => void> = []
  const subscription = new EventEmitter()
  const requests = new EventEmitter()
  const commands: TerminalCommand[] = []
  const decoded: number[] = []
  const displayed: Array<TerminalState | null> = []
  const resets: boolean[] = []
  const controller = attachTerminalStream(projectId, {
    terminal(command) {
      commands.push(command)
      const { promise, resolve } = Promise.withResolvers<TerminalResult>()
      pending.push(resolve)
      requests.emit('snapshot')
      return promise
    },
    onTerminalEvent(listener) {
      subscription.on('event', listener)
      return () => { subscription.off('event', listener) }
    },
  }, {
    state: value => displayed.push(value),
    replay(data, reset, truncated) {
      if (reset) {
        decoded.length = 0
        resets.push(truncated)
      }
      decoded.push(...data)
    },
    output: data => { decoded.push(...data) },
    unavailable() { assert.fail('Unexpected terminal connection loss') },
  })

  return {
    commands, displayed, resets, controller,
    text: () => new TextDecoder().decode(Uint8Array.from(decoded)),
    send: (event: TerminalEvent) => { subscription.emit('event', event) },
    async respond(value: TerminalResult) {
      const reply = pending.shift()
      assert.ok(reply)
      reply(value)
      await Promise.resolve()
    },
    requested: () => once(requests, 'snapshot', { signal: AbortSignal.timeout(1000) }),
  }
}

test('attach subscribes before the snapshot and merges overlapping raw bytes without reviving an old state', async () => {
  const test = fixture()
  try {
    const bytes = encode('a€b')
    assert.deepEqual(test.commands, [{ type: 'snapshot', projectId }])
    test.send(state({ ...running, status: 'starting' }))
    test.send(output(0, bytes.subarray(0, 3)))
    test.send(output(3, bytes.subarray(3)))
    test.send(output(0, encode('foreign'), { ...running, projectId: 'other' }))
    await test.respond(snapshot(stopped, 0, bytes.subarray(0, 4)))
    assert.equal(test.text(), 'a€b')
    assert.deepEqual(test.displayed, [stopped])
    test.send(output(0, bytes))
    assert.equal(test.text(), 'a€b')
    assert.equal(test.commands.length, 1)
  } finally { test.controller.close() }
})

test('a stream gap refreshes the same project and replaces the view with the bounded retained tail', async () => {
  const test = fixture()
  try {
    await test.respond(snapshot(running, 0, encode('hello')))
    const requested = test.requested()
    test.send(output(12, encode('later')))
    await requested
    await test.respond(snapshot(running, 12, encode('later')))
    assert.equal(test.text(), 'later')
    assert.deepEqual(test.resets, [false, true])
    assert.deepEqual(test.commands.map(command => command.type), ['snapshot', 'snapshot'])
  } finally { test.controller.close() }
})

test('a detached pane ignores in-flight snapshots and subsequent output', async () => {
  const test = fixture()
  test.controller.close()
  await test.respond(snapshot(running, 0, encode('old project')))
  test.send(output(11, encode('late')))
  assert.equal(test.text(), '')
  assert.deepEqual(test.displayed, [])
})

test('byte overlap never consumes missing data', () => {
  assert.equal(terminalDelta(3, 4, encode('later')), undefined)
  assert.deepEqual(terminalDelta(7, 5, encode('before')), encode('fore'))
  assert.deepEqual(terminalDelta(7, 0, encode('old')), new Uint8Array())
})
