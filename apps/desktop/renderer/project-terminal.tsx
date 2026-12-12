import { useEffect, useRef, useState } from 'react'
import { Button, useComputedColorScheme } from '@mantine/core'
import { Terminal, type ITheme } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import '@xterm/xterm/css/xterm.css'
import type { Project } from '../../../packages/contracts'
import { MAX_TERMINAL_DIMENSION, MAX_TERMINAL_INPUT_CHARS,
  type TerminalResult, type TerminalState } from '../../../packages/contracts/terminal'
import { useInterfaceLocale } from './locale-provider'
import { terminalMessages } from './terminal-messages'
import { attachTerminalStream } from './terminal-stream'
import './project-terminal.css'

type SurfaceState = { kind: 'attaching' | 'unavailable' } | { kind: 'ready'; terminal: TerminalState | null }
type Fault = Extract<TerminalResult, { kind: 'rejected' }>['reason'] | 'inputTooLong' | 'unconfirmed'
type Operation = 'start' | 'stop'
type Text = typeof terminalMessages.ru
type Geometry = { cols: number; rows: number }
const inputQueueLimit = MAX_TERMINAL_INPUT_CHARS * 4

function isActive(state: TerminalState | null): boolean {
  return state?.status === 'starting' || state?.status === 'running' || state?.status === 'stopping'
}

function palette(element: HTMLElement): ITheme {
  const css = getComputedStyle(element)
  const token = (name: string) => css.getPropertyValue(name).trim()
  const light = document.documentElement.dataset.mantineColorScheme === 'light'
  return {
    background: token('--background'), foreground: token('--text'), cursor: token('--accent'),
    cursorAccent: token('--background'), selectionBackground: token('--border'),
    black: light ? '#263345' : '#11171e', brightBlack: light ? '#526276' : '#8a9db3',
    white: light ? '#515f72' : '#cdd9e5', brightWhite: light ? '#233245' : '#eef4fa',
    red: light ? '#9a352d' : '#ff9d90', green: light ? '#267344' : '#8fe0a8',
    yellow: light ? '#76540f' : '#f3d183', blue: light ? '#315dac' : '#9dbdfb',
    magenta: light ? '#805194' : '#d8b6ee', cyan: light ? '#146b65' : '#86ded2',
  }
}

interface TerminalActions {
  operation(action: Operation): Promise<void>
  reconnect(): void
  focus(): void
  appearance(text: Text): void
}

export function ProjectTerminal({ project }: { project: Pick<Project, 'id' | 'title'> }) {
  const { locale } = useInterfaceLocale()
  const text = terminalMessages[locale]
  const theme = useComputedColorScheme('light', { getInitialValueInEffect: false })
  const host = useRef<HTMLDivElement>(null)
  const heading = useRef<HTMLHeadingElement>(null)
  const actions = useRef<TerminalActions>(null)
  const latestText = useRef(text)
  const [surface, setSurface] = useState<SurfaceState>({ kind: 'attaching' })
  const [operation, setOperation] = useState<Operation>()
  const [fault, setFault] = useState<Fault>()
  const [truncated, setTruncated] = useState(false)

  useEffect(() => {
    latestText.current = text
    actions.current?.appearance(text)
  }, [text, theme])

  useEffect(() => {
    const target = host.current
    if (!target) return
    const element = target
    const projectId = project.id
    const bridge = window.piPa
    let active = true
    let available = false
    let state: TerminalState | null = null
    let terminal: Terminal | undefined
    let fit: FitAddon | undefined
    let stream: ReturnType<typeof attachTerminalStream> | undefined
    let populated = false
    let replaying = 0
    let focusSessionId: string | undefined
    let pendingOperation: Operation | undefined
    let animation = 0
    let resizeTimer: ReturnType<typeof setTimeout> | undefined
    let lastSize: (Geometry & { sessionId: string }) | undefined
    let writing = false
    let inputChars = 0
    const inputQueue: Array<{ sessionId: string; data: string }> = []

    const visible = () => element.clientWidth > 0 && element.clientHeight > 0
    const acceptingInput = () => available && !pendingOperation && state?.status === 'running' && replaying === 0 && visible()

    function clearInput() {
      inputQueue.length = 0
      inputChars = 0
    }

    function updateInput() {
      if (!terminal) return
      const enabled = acceptingInput()
      terminal.options.disableStdin = !enabled
      const input = terminal.textarea
      if (input) {
        input.tabIndex = enabled ? 0 : -1
        input.setAttribute('aria-disabled', String(!enabled))
      }
      if (enabled && focusSessionId === state?.sessionId && focusSessionId !== undefined) {
        focusSessionId = undefined
        terminal.focus()
      }
    }

    async function flushInput() {
      if (writing) return
      writing = true
      try {
        while (active && inputQueue.length && acceptingInput()) {
          const item = inputQueue.shift()!
          inputChars -= item.data.length
          if (item.sessionId !== state?.sessionId) continue
          let result: TerminalResult
          try { result = await bridge.terminal({ type: 'write', projectId, ...item }) }
          catch {
            if (active && item.sessionId === state?.sessionId) {
              setFault('unconfirmed')
              clearInput()
            }
            return
          }
          if (!active || item.sessionId !== state?.sessionId) return
          if (result.kind !== 'accepted') {
            clearInput()
            setFault(result.kind === 'rejected' ? result.reason : 'unconfirmed')
            if (result.kind === 'rejected' && result.reason === 'stale') void stream?.refresh()
            return
          }
        }
      } finally {
        writing = false
        if (active && inputQueue.length && acceptingInput()) void flushInput()
      }
    }

    function acceptInput(data: string) {
      if (!active || !state || !acceptingInput() || data.length === 0) return
      if (data.length > MAX_TERMINAL_INPUT_CHARS) { setFault('inputTooLong'); return }
      if (inputChars + data.length > inputQueueLimit) { setFault('backpressure'); return }
      inputChars += data.length
      inputQueue.push({ sessionId: state.sessionId, data })
      setFault(undefined)
      void flushInput()
    }

    function appearance(labels: Text) {
      Terminal.strings.promptLabel = labels.input
      Terminal.strings.tooMuchOutput = labels.outputBusy
      if (!terminal) return
      terminal.options.theme = palette(element)
      terminal.textarea?.setAttribute('aria-label', labels.input)
    }

    function buildTerminal() {
      terminal?.dispose()
      populated = false
      replaying = 0
      fit = new FitAddon()
      terminal = new Terminal({
        cols: 40, rows: 12, scrollback: 2500, fontSize: 13, lineHeight: 1.15,
        fontFamily: '"Cascadia Mono", Consolas, monospace', cursorBlink: true,
        screenReaderMode: true, disableStdin: true, theme: palette(element),
      })
      appearance(latestText.current)
      terminal.loadAddon(fit)
      // Shell output has no authority to open links or access the clipboard.
      terminal.parser.registerOscHandler(8, () => true)
      terminal.parser.registerOscHandler(52, () => true)
      terminal.attachCustomKeyEventHandler(event => {
        if (event.type === 'keydown' && event.key === 'Escape' && event.shiftKey) {
          event.preventDefault()
          heading.current?.focus()
          return false
        }
        return true
      })
      terminal.onData(acceptInput)
      terminal.open(element)
      resizeLocal()
      updateInput()
    }

    function queueResize() {
      clearTimeout(resizeTimer)
      resizeTimer = setTimeout(() => {
        if (!active || !terminal || !visible() || state?.status !== 'running') return
        const { sessionId } = state
        const { cols, rows } = terminal
        if (lastSize?.sessionId === sessionId && lastSize.cols === cols && lastSize.rows === rows) return
        lastSize = { sessionId, cols, rows }
        void bridge.terminal({ type: 'resize', projectId, sessionId, cols, rows }).then(result => {
          if (!active || sessionId !== state?.sessionId) return
          if (result.kind === 'rejected' && result.reason === 'stale') void stream?.refresh()
        }).catch(() => { /* The next visible fit can use the current session size. */ })
      }, 80)
    }

    function resizeLocal() {
      if (!terminal || !fit || !visible()) return
      const size = fit.proposeDimensions()
      if (!size) return
      const limit = (value: number) => Math.min(MAX_TERMINAL_DIMENSION, Math.max(1, value))
      terminal.resize(limit(size.cols), limit(size.rows))
      queueResize()
    }

    function openStream() {
      if (stream) return
      buildTerminal()
      stream = attachTerminalStream(projectId, bridge, {
        state(next) {
          if (state?.sessionId !== next?.sessionId || next?.status !== 'running') clearInput()
          state = next
          available = true
          setSurface({ kind: 'ready', terminal: next })
          if (state?.status === 'running') queueResize()
          updateInput()
        },
        replay(data, reset, clipped) {
          if (reset) {
            setTruncated(clipped)
            if (populated) buildTerminal()
          }
          const target = terminal
          if (!target || !data.length) return
          populated = true
          replaying++
          updateInput()
          target.write(data, () => {
            if (!active || target !== terminal) return
            replaying--
            updateInput()
            void flushInput()
          })
        },
        output(data) {
          populated = true
          terminal?.write(data)
        },
        unavailable() {
          available = false
          clearInput()
          setSurface({ kind: 'unavailable' })
          updateInput()
        },
      })
    }

    async function changeOperation(action: Operation) {
      const current = state
      if (!active || !terminal || !available || pendingOperation) return
      if (action === 'start' && (isActive(current) || current?.status === 'unknown')) return
      if (action === 'stop' && (!current || (current.status !== 'starting' && current.status !== 'running'))) return
      pendingOperation = action
      setOperation(action)
      setFault(undefined)
      if (action === 'stop') clearInput()
      updateInput()
      try {
        const result = action === 'stop' && current
          ? await bridge.terminal({ type: 'stop', projectId, sessionId: current.sessionId })
          : await bridge.terminal({ type: 'start', projectId, cols: terminal.cols, rows: terminal.rows })
        if (!active) return
        const reported = result.kind === 'state' || result.kind === 'snapshot' ? result.state : undefined
        if (result.kind === 'rejected') setFault(result.reason)
        else if (reported && reported.projectId !== projectId) setFault('unconfirmed')
        else if (action === 'start' && reported) focusSessionId = reported.sessionId
        else if (action === 'start') setFault('unconfirmed')
      } catch {
        if (active) setFault('unconfirmed')
      } finally {
        pendingOperation = undefined
        if (active) {
          setOperation(undefined)
          updateInput()
          void stream?.refresh()
        }
      }
    }

    function measure() {
      cancelAnimationFrame(animation)
      animation = requestAnimationFrame(() => {
        if (!active) return
        if (visible()) {
          if (stream) resizeLocal()
          else openStream()
        }
        updateInput()
        void flushInput()
      })
    }

    const observer = new ResizeObserver(measure)
    observer.observe(element)
    measure()
    actions.current = { operation: changeOperation, reconnect: () => { void stream?.refresh() }, appearance,
      focus: () => { if (active && acceptingInput()) terminal?.focus() } }
    return () => {
      active = false
      cancelAnimationFrame(animation)
      clearTimeout(resizeTimer)
      observer.disconnect()
      stream?.close()
      terminal?.dispose()
      clearInput()
      actions.current = null
    }
  }, [project.id])

  const current = surface.kind === 'ready' ? surface.terminal : null
  const status = operation === 'start' ? text.status.starting : operation === 'stop' ? text.status.stopping :
    current ? text.status[current.status] : surface.kind === 'ready' ? text.closed : text[surface.kind]
  return <section className="project-terminal context-section" aria-label={text.region}>
    <header className="project-terminal-controls">
      <h3 ref={heading} tabIndex={-1}><bdi>{project.title}</bdi></h3>
      <p className="project-terminal-status" role="status">{status}
        {current?.exitCode !== undefined && <> · {text.exitCode(current.exitCode)}</>}
      </p>
      <div className="project-terminal-actions">
        {surface.kind === 'ready' && !isActive(current) && current?.status !== 'unknown' &&
          <Button type="button" className="button button-small button-primary" disabled={operation !== undefined}
            onClick={() => { void actions.current?.operation('start') }}>{text.open}</Button>}
        {surface.kind === 'ready' && current?.status === 'running' &&
          <Button type="button" className="button button-small button-quiet" variant="default" disabled={operation !== undefined}
            onClick={() => actions.current?.focus()}>{locale === 'ru' ? 'Фокус' : 'Focus'}</Button>}
        {surface.kind === 'ready' && isActive(current) &&
          <Button type="button" className="button button-small" variant="default" disabled={operation !== undefined || current?.status === 'stopping'}
            onClick={() => { void actions.current?.operation('stop') }}>{text.stop}</Button>}
        {surface.kind === 'unavailable' &&
          <Button type="button" className="button button-small" variant="default" onClick={() => actions.current?.reconnect()}>{text.reconnect}</Button>}
      </div>
      {fault && <p className="error-text" role="alert">{text.faults[fault]}</p>}
      {truncated && <p className="project-terminal-hint">{text.truncated}</p>}
      {current?.status === 'running' && <p className="project-terminal-hint">{text.leaveHint}</p>}
    </header>
    <div className="project-terminal-host" ref={host} />
  </section>
}
