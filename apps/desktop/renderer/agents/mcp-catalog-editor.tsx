import { Button, Checkbox, NativeSelect, TextInput } from '@mantine/core'
import { useCallback, useEffect, useRef, useState } from 'react'
import type { DesktopValue } from '../../../../packages/contracts'
import {
  MAX_AGENT_MCP_TOOLS, normalizeMcpEndpoint, type McpRequest, type McpToolEffect, type McpToolGrant, type McpValue,
} from '../../../../packages/contracts/mcp'
import { useInterfaceLocale } from '../locale-provider'
import { mcpMessages } from './mcp-messages'

type Discovery = Extract<McpValue, { kind: 'mcp_discovery' }>
type CatalogStatus = 'loading' | 'ready' | 'unavailable'
type Operation = 'discover' | 'trust' | 'disable'

function isMcpReply<Kind extends McpValue['kind']>(value: DesktopValue, kind: Kind): value is Extract<McpValue, { kind: Kind }> {
  return 'kind' in value && value.kind === kind
}

async function requestMcp<Kind extends McpValue['kind']>(command: McpRequest, kind: Kind) {
  const value = await window.piPa.request(command)
  if (!isMcpReply(value, kind)) throw new Error('Unexpected MCP catalog response')
  return value
}

export function useMcpCatalog(enabled: boolean) {
  const [tools, setTools] = useState<McpToolGrant[]>([])
  const [status, setStatus] = useState<CatalogStatus>('loading')
  const requestId = useRef(0)
  const refresh = useCallback(async () => {
    const id = ++requestId.current
    setStatus('loading')
    try {
      const value = await requestMcp({ type: 'mcp.list' }, 'mcp_catalog')
      if (id !== requestId.current) return
      setTools(value.tools)
      setStatus('ready')
    } catch { if (id === requestId.current) setStatus('unavailable') }
  }, [])

  useEffect(() => {
    if (enabled) void refresh()
    return () => { ++requestId.current }
  }, [enabled, refresh])

  function remember(tool: McpToolGrant) {
    setTools(current => current.some(entry => entry.id === tool.id)
      ? current.map(entry => entry.id === tool.id ? tool : entry)
      : [tool, ...current])
  }

  function invalidate() {
    ++requestId.current
    setStatus('unavailable')
  }

  return { tools, status, refresh, remember, invalidate }
}

type Catalog = ReturnType<typeof useMcpCatalog>

export function McpCatalogEditor({ catalog, disabled }: { catalog: Catalog; disabled: boolean }) {
  const { locale } = useInterfaceLocale()
  const labels = mcpMessages[locale]
  const [endpoint, setEndpoint] = useState('')
  const [invalidEndpoint, setInvalidEndpoint] = useState(false)
  const [preview, setPreview] = useState<Discovery>()
  const [toolName, setToolName] = useState('')
  const [approved, setApproved] = useState(false)
  const [expired, setExpired] = useState(false)
  const [revokeId, setRevokeId] = useState<string>()
  const [activity, setActivity] = useState<Operation>()
  const [error, setError] = useState<Operation>()
  const [notice, setNotice] = useState<McpToolGrant>()
  const result = useRef<HTMLParagraphElement>(null)
  const inFlight = useRef(false)
  const working = activity !== undefined
  const locked = disabled || working || catalog.status !== 'ready'
  const reviewed = preview?.tools.find(tool => tool.name === toolName)
  const effect = reviewed?.effect
  const eligible = reviewed?.canTrust === true && (effect === 'read' || effect === 'write') &&
    (reviewed.destructive === undefined || (effect === 'write' && reviewed.destructive === true))
  const writing = effect === 'write'

  useEffect(() => {
    if (!preview) return
    const timer = setTimeout(() => setExpired(true), Math.max(0, preview.expiresAt - Date.now()))
    return () => clearTimeout(timer)
  }, [preview])

  useEffect(() => {
    if (notice || error) result.current?.focus()
  }, [notice, error])

  function clearPreview() {
    setPreview(undefined)
    setToolName('')
    setApproved(false)
    setExpired(false)
  }

  async function perform(operation: Operation, run: () => Promise<void>) {
    if (locked || inFlight.current) return
    inFlight.current = true
    setActivity(operation)
    setError(undefined)
    setNotice(undefined)
    try { await run() }
    catch {
      setError(operation)
      if (operation !== 'discover') catalog.invalidate()
    } finally {
      inFlight.current = false
      setActivity(undefined)
    }
  }

  function discover() {
    const address = normalizeMcpEndpoint(endpoint)
    if (!address) { setInvalidEndpoint(true); return }
    void perform('discover', async () => {
      clearPreview()
      setRevokeId(undefined)
      setPreview(await requestMcp({ type: 'mcp.discover', endpoint: address }, 'mcp_discovery'))
    })
  }

  function trust() {
    if (!preview || !reviewed || !eligible || !approved) return
    if (preview.expiresAt <= Date.now()) { setExpired(true); return }
    const request = { type: 'mcp.trust', discoveryId: preview.discoveryId, toolName: reviewed.name, effect } as const
    void perform('trust', async () => {
      clearPreview()
      const { tool } = await requestMcp(request, 'mcp_grant')
      if (tool.name !== request.toolName || tool.endpoint !== preview.endpoint || tool.status !== 'enabled' ||
          tool.effect !== request.effect || tool.destructive !== reviewed.destructive) throw new Error('Unexpected MCP grant')
      catalog.remember(tool)
      setNotice(tool)
    })
  }

  function revoke(id: string) {
    if (revokeId !== id) return
    void perform('disable', async () => {
      setRevokeId(undefined)
      const { tool } = await requestMcp({ type: 'mcp.disable', toolId: id }, 'mcp_grant')
      if (tool.id !== id || tool.status !== 'disabled') throw new Error('Unexpected MCP revocation')
      catalog.remember(tool)
      setNotice(tool)
    })
  }

  return <section className="agent-editor-section agent-mcp" aria-labelledby="agent-mcp-heading">
    <div className="agent-editor-section-heading">
      <h3 id="agent-mcp-heading">{labels.title}</h3>
      <Button className="button button-small" variant="default" disabled={disabled || working || catalog.status === 'loading'}
        onClick={() => { setError(undefined); setNotice(undefined); void catalog.refresh() }}>{labels.refresh}</Button>
    </div>
    {catalog.status === 'loading' && <p className="agent-context-note" role="status">{labels.loading}</p>}
    {catalog.status === 'unavailable' && !error && <p className="agent-context-note agent-error-text" role="alert">{labels.unavailable}</p>}
    {error && <p ref={result} tabIndex={-1} className="agent-context-note agent-error-text" role="alert">{labels.errors[error]}</p>}
    {notice && <p ref={result} tabIndex={-1} className="agent-context-note" role="status">
      <code>{notice.name}</code> · {labels.statuses[notice.status]}
    </p>}
    {working && <p className="agent-context-note" role="status">{activity === 'discover' ? labels.discoveryBusy : labels.working}</p>}
    <form className="agent-mcp-discovery" onSubmit={event => { event.preventDefault(); discover() }}>
      <TextInput classNames={inputClasses} label={labels.endpoint} description={labels.endpointHint} type="url" maxLength={1024}
        required disabled={locked} value={endpoint} error={invalidEndpoint ? labels.invalidEndpoint : undefined}
        onChange={event => { setEndpoint(event.currentTarget.value); setInvalidEndpoint(false); clearPreview() }} />
      <Button type="submit" className="button button-small" variant="default" disabled={locked}>{labels.discover}</Button>
    </form>
    {preview && <div className="agent-mcp-review">
      <code className="agent-mcp-data" dir="ltr">{preview.endpoint}</code>
      {preview.tools.length === 0 ? <p className="agent-context-note" role="status">{labels.noneDiscovered}</p> :
        <NativeSelect classNames={inputClasses} label={labels.discoveredTool} value={toolName} disabled={locked || expired}
          onChange={event => { setToolName(event.currentTarget.value); setApproved(false) }}>
          <option value="" disabled>{labels.chooseTool}</option>
          {preview.tools.map(tool => <option key={tool.name} value={tool.name}>{tool.name}</option>)}
        </NativeSelect>}
      {expired && <p className="agent-context-note agent-error-text" role="status">{labels.expired}</p>}
      {reviewed && <>
        <McpToolTitle name={reviewed.name} effect={effect} destructive={reviewed.destructive} />
        <p className="agent-mcp-data" dir="auto">{reviewed.description ?? labels.noDescription}</p>
        <p id="agent-mcp-schema-label" className="agent-context-note">{labels.schema}</p>
        <pre className="agent-mcp-schema" aria-labelledby="agent-mcp-schema-label" tabIndex={0}>{JSON.stringify(reviewed.inputSchema, null, 2)}</pre>
        {eligible ? <>
          <p className="agent-context-note">{writing ? labels.trustWriteScope : labels.trustScope}</p>
          <Checkbox classNames={checkboxClasses} label={writing ? labels.confirmWrite : labels.confirmTrust}
            description={reviewed.destructive ? labels.destructiveHint : undefined} disabled={locked || expired} checked={approved}
            onChange={event => setApproved(event.currentTarget.checked)} />
          <Button className="button button-primary" disabled={locked || expired || !approved} onClick={trust}>
            {writing ? labels.trustWrite : labels.trust}
          </Button>
        </> : <p className="agent-context-note">{labels.ineligible}</p>}
      </>}
    </div>}
    {catalog.status === 'ready' && catalog.tools.length === 0 && <p className="agent-context-note">{labels.empty}</p>}
    {catalog.tools.length > 0 && <ul className="agent-mcp-list" aria-label={labels.permissions}>
      {catalog.tools.map(tool => <li key={tool.id} className="agent-mcp-entry" data-tool-id={tool.id}>
        <McpToolTitle name={tool.name} effect={tool.effect} destructive={tool.destructive} />
        <span className="agent-context-note">{catalog.status === 'ready' ? labels.statuses[tool.status] : labels.missing}</span>
        <code className="agent-mcp-data" dir="ltr">{tool.endpoint}</code>
        {tool.description && <span className="agent-mcp-data" dir="auto">{tool.description}</span>}
        {tool.status !== 'disabled' && (revokeId === tool.id ? <div className="agent-mcp-actions">
          <Button className="button button-small" variant="default" disabled={locked} onClick={() => revoke(tool.id)}>{labels.confirmRevoke}</Button>
          <Button className="button button-small" variant="default" disabled={working} onClick={() => setRevokeId(undefined)}>{labels.cancel}</Button>
        </div> : <Button className="button button-small" variant="default" disabled={locked}
          onClick={() => setRevokeId(tool.id)}>{labels.revoke}</Button>)}
      </li>)}
    </ul>}
  </section>
}

const inputClasses = { label: 'agent-input-label', input: 'agent-input', error: 'agent-input-error' }
const checkboxClasses = { label: 'agent-tool-label', description: 'agent-tool-description' }

function McpToolTitle({ name, effect, destructive }: { name: string; effect?: McpToolEffect; destructive?: true }) {
  const { locale } = useInterfaceLocale()
  const labels = mcpMessages[locale]
  return <div className="agent-mcp-tool-title">
    <strong><code>{name}</code></strong>
    {(effect === 'read' || effect === 'write') &&
      <span className="agent-tool-effect" data-mcp-effect={effect}>{labels.effects[effect]}</span>}
    {destructive && <span className="agent-tool-effect">{labels.destructive}</span>}
  </div>
}

export function McpToolSelection({ catalog, selected, disabled, onChange }: {
  catalog: Catalog; selected: readonly string[]; disabled: boolean; onChange(ids: readonly string[]): void;
}) {
  const { locale } = useInterfaceLocale()
  const labels = mcpMessages[locale]
  const known = catalog.tools.filter(tool => selected.includes(tool.id) ||
    (catalog.status === 'ready' && tool.status === 'enabled' && (tool.effect === 'read' || tool.effect === 'write')))
  const choices = [...known.map(tool => ({ id: tool.id, tool })),
    ...selected.filter(id => !known.some(tool => tool.id === id)).map(id => ({ id, tool: undefined }))]
  return <fieldset className="agent-tool-group">
    <legend>MCP <span>· {labels.selected(selected.length, MAX_AGENT_MCP_TOOLS)}</span></legend>
    {catalog.status === 'ready' && choices.length === 0 && <p className="agent-context-note">{labels.selectionEmpty}</p>}
    {catalog.status === 'ready' && choices.some(({ tool }) => tool?.status !== 'enabled') &&
      <p className="agent-context-note">{labels.draftUnavailable}</p>}
    {choices.map(({ id, tool }) => {
      const checked = selected.includes(id)
      const canAdd = catalog.status === 'ready' && tool?.status === 'enabled' && selected.length < MAX_AGENT_MCP_TOOLS
      const writing = tool?.effect === 'write'
      const name = writing ? `${tool.name} · ${labels.effects.write}` : tool?.name ?? id
      const availability = catalog.status === 'ready' && tool
        ? tool.status === 'enabled' ? tool.endpoint : labels.statuses[tool.status]
        : labels.missing
      const description = [
        writing ? labels.writeSelectionHint : tool?.effect === 'read' ? labels.effects.read : undefined,
        tool?.destructive ? labels.destructive : undefined,
        availability,
      ].filter(Boolean).join(' · ')
      return <Checkbox key={id} classNames={checkboxClasses} label={name} description={description}
        disabled={disabled || (!checked && !canAdd)} checked={checked} onChange={event => {
          if (!event.currentTarget.checked) onChange(selected.filter(value => value !== id))
          else if (canAdd) onChange([...selected, id])
        }} />
    })}
  </fieldset>
}

export function McpRevisionTools({ ids, tools }: { ids: readonly string[]; tools: readonly McpToolGrant[] }) {
  const { locale } = useInterfaceLocale()
  const labels = mcpMessages[locale]
  if (ids.length === 0) return <>{labels.noneInRevision}</>
  return <ul className="agent-mcp-revision">
    {ids.map(id => {
      const tool = tools.find(item => item.id === id)
      return <li key={id}>{tool && <McpToolTitle name={tool.name} effect={tool.effect} destructive={tool.destructive} />}<code>{id}</code></li>
    })}
  </ul>
}
