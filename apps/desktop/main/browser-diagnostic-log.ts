import { randomUUID } from 'node:crypto'

// Keep page data in the owning WebContents only. Do not copy it to the fault log.
const capacity = 96
const maxBytes = 24 * 1024
type Message = Pick<Electron.WebContentsConsoleMessageEventParams, 'level' | 'message' | 'lineNumber'>
type RequestEntry = {
  id: string
  method: string
  url: string
  resourceType: string
  state: 'pending' | 'completed' | 'failed'
  status: number | null
  durationMs: number | null
  error?: string
  fromCache?: boolean
}
type Log = {
  messages: Message[]
  requests: Map<number, {entry: RequestEntry; start: number}>
  droppedMessages: number
  droppedRequests: number
}
const logs = new WeakMap<Electron.WebContents, Log>()
const sessions = new WeakMap<Electron.Session, Map<number, Log>>()

const sensitive = /(?:authorization|(?:set-)?cookie|password|passphrase|secret|(?:api|private)[_ -]?key|(?:access[_ -]?|refresh[_ -]?)?token|пароль|токен|секрет)["']?\s*[:=]|\bbearer\s+|-----BEGIN .*PRIVATE KEY|\b(?:sk-|ghp_|eyJ)[\w.-]{12,}/i
function address(raw: string): string {
  try {
    if (raw.length > 8192) return '[long URL]'
    const url = new URL(raw)
    if (!['http:', 'https:', 'ws:', 'wss:', 'pipa-project:'].includes(url.protocol)) return ''
    const origin = url.protocol === 'pipa-project:' ? 'project:' : url.origin
    const path = url.pathname.replace(/\/(?:token|auth|secret|password|api[-_]?key)\/[^/]+/gi, '/[redacted]')
    return (origin + (sensitive.test(path) ? '/[redacted]' : path)).slice(0, 384)
  } catch { return '' }
}

function messageText(raw: string): string {
  const text = raw.slice(0, 2048).replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, ' ')
    .replace(/(?:https?|wss?|pipa-project):\/\/[^\s<>"']+/gi, value => address(value) || '[url]')
    .replace(/\b(?:data|file):[^\s<>"']+/gi, '[url]')
    .replace(/\S+/g, part => part.includes('/') || part.includes('?') ? part.split(/[?#]/, 1)[0] : part)
  return sensitive.test(text) ? '[redacted]' : text.slice(0, 512)
}

// Electron uses only the last listener for each webRequest event. Route passive
// events once per partition, never install a separate listener for each tab.
// https://www.electronjs.org/docs/latest/api/web-request
function watchSession(session: Electron.Session) {
  const existing = sessions.get(session)
  if (existing) return existing
  const tabs = new Map<number, Log>()
  const owner = (d: {webContentsId?: number; webContents?: Electron.WebContents}) =>
    d.webContentsId === undefined ? d.webContents && logs.get(d.webContents) : tabs.get(d.webContentsId)
  const web = session.webRequest
  web.onSendHeaders(details => {
    const log = owner(details)
    if (!log) return
    const url = address(details.url)
    if (!url) return
    const previous = log.requests.get(details.id)
    if (previous) { // Keep the handle across redirects and show the final URL.
      previous.entry.url = url
      previous.entry.method = details.method.slice(0, 32)
      return
    }
    if (log.requests.size >= capacity) {
      log.requests.delete(log.requests.keys().next().value!)
      log.droppedRequests++
    }
    log.requests.set(details.id, {
      start: performance.now(),
      entry: {
        id: randomUUID(), method: details.method.slice(0, 32), url, resourceType: details.resourceType,
        state: 'pending', status: null, durationMs: null,
      },
    })
  })
  function finish(details: Electron.OnCompletedListenerDetails | Electron.OnErrorOccurredListenerDetails) {
    const request = owner(details)?.requests.get(details.id)
    if (!request) return // Includes late completions for an earlier document.
    const {entry, start} = request
    entry.durationMs = Math.round(performance.now() - start)
    entry.fromCache = details.fromCache
    if ('statusCode' in details) {
      entry.state = 'completed'
      entry.status = details.statusCode
    } else {
      entry.state = 'failed'
      entry.error = /^net::ERR_[A-Z0-9_]{1,80}$/.test(details.error) ? details.error : 'network error'
    }
  }
  web.onCompleted(finish)
  web.onErrorOccurred(finish)
  sessions.set(session, tabs)
  return tabs
}

export function watchBrowserLog(wc: Electron.WebContents): void {
  if (logs.has(wc)) return
  const log: Log = {messages: [], requests: new Map(), droppedMessages: 0, droppedRequests: 0}
  const id = wc.id
  const tabs = wc.session?.webRequest && watchSession(wc.session)
  tabs?.set(id, log)
  logs.set(wc, log)
  function clear() {
    log.messages.length = 0
    log.requests.clear()
    log.droppedMessages = log.droppedRequests = 0
  }
  wc.on('did-start-navigation', event => { if (event.isMainFrame && !event.isSameDocument) clear() })
  wc.on('did-navigate-in-page', (_event, _url, main) => { if (main) clear() })
  wc.on('render-process-gone', clear)
  wc.once('destroyed', () => {
    clear()
    logs.delete(wc)
    tabs?.delete(id)
  })
  wc.on('console-message', ({level, message, lineNumber}) => {
    if (log.messages.length >= capacity) {
      log.messages.shift()
      log.droppedMessages++
    }
    log.messages.push({level, message: messageText(message), lineNumber})
  })
}

function recent(items: (Message | RequestEntry)[], dropped: number) {
  const entries = []
  let bytes = 128
  for (let i = items.length - 1; i >= 0; i--) {
    bytes += Buffer.byteLength(JSON.stringify(items[i])) + 1
    if (bytes > maxBytes) break
    entries.push({...items[i]})
  }
  dropped += items.length - entries.length
  return {entries: entries.reverse(), truncated: dropped > 0, dropped}
}

export function readBrowserLog(wc: Electron.WebContents, op: 'console' | 'network.list' | 'network.get', id?: string): Record<string, unknown> {
  const log = logs.get(wc)
  if (!log) throw Error('Журнал вкладки недоступен.')
  if (op === 'console') return recent(log.messages, log.droppedMessages)
  const requests = Array.from(log.requests.values(), item => item.entry)
  if (op === 'network.list') return recent(requests, log.droppedRequests)
  const entry = requests.find(item => item.id === id)
  if (!entry) throw Error('Запрос недоступен. Обновите список запросов текущей страницы.')
  return {entry: {...entry}}
}
