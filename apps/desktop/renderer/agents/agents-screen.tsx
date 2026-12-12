import { Button } from '@mantine/core'
import { useRef, useState, type Dispatch, type SetStateAction } from 'react'
import { createPortal } from 'react-dom'
import type { AgentDefinition, PiModel } from '../../../../packages/contracts'
import { createDraftAgent, equalAgentFields, equalSettings, makeRevision, type AgentSettings, type MockAgent } from './agent-config'
import { AgentAvatar, AgentRevisions, AgentSettingsEditor, AgentToolsEditor, type AgentModelSource } from './agent-editor'
import { McpCatalogEditor, useMcpCatalog } from './mcp-catalog-editor'
import { AgentSkillCatalog } from './skill-catalog'
import { useInterfaceLocale } from '../locale-provider'
import { agentCatalogText } from './agent-messages'
import './agents.css'

export { createExampleAgents, type MockAgent } from './agent-config'

interface AgentsScreenProps {
  agents: MockAgent[]
  onChange(agents: MockAgent[]): void
  inspectorHost?: HTMLElement | null
}

export function AgentsScreen({ agents, onChange, inspectorHost }: AgentsScreenProps) {
  function commit(agent: MockAgent, draft: AgentSettings, publish: boolean): MockAgent {
    const revision = publish
      ? makeRevision(crypto.randomUUID(), (agent.revisions.at(-1)?.number ?? 0) + 1, draft)
      : undefined
    const updated: MockAgent = {
      ...agent,
      name: draft.name,
      draft,
      revisions: revision === undefined ? agent.revisions : [...agent.revisions, revision],
    }
    onChange(agents.map((item) => item.id === updated.id ? updated : item))
    return updated
  }

  return (
    <AgentCatalog
      agents={agents}
      inspectorHost={inspectorHost}
      commands={{
        create: () => {
          const agent = createDraftAgent()
          onChange([...agents, agent])
          return agent
        },
        save: (agent, draft) => commit(agent, draft, false),
        publish: (agent, draft) => commit(agent, draft, true),
      }}
    />
  )
}

type AgentEdits=Record<string,AgentSettings>
type EditsState=[AgentEdits,Dispatch<SetStateAction<AgentEdits>>]
export interface ProductionAgentsScreenProps {
  editsState?:EditsState
  agents: readonly AgentDefinition[]
  models: readonly PiModel[]
  modelsError?: string
  loadingModels: boolean
  loadingAgents?: boolean
  agentsError?: string
  projectId?: string
  inspectorHost?: HTMLElement | null
  onRefreshModels(): void
  onRefreshAgents?: () => void
  onStartChat?(revisionId: string): void
  onCreate(): Promise<AgentDefinition>
  onSave(id: string, expectedVersion: number, settings: AgentSettings): Promise<AgentDefinition>
  onPublish(id: string, expectedVersion: number): Promise<AgentDefinition>
}

export function ProductionAgentsScreen(props: ProductionAgentsScreenProps) {
  return (
    <AgentCatalog
      agents={props.agents}
      editsState={props.editsState}
      projectId={props.projectId}
      inspectorHost={props.inspectorHost}
      catalogState={{ loading: props.loadingAgents, error: props.agentsError, onRefresh: props.onRefreshAgents }}
      modelSource={{ models: props.models, loading: props.loadingModels, error: props.modelsError, onRefresh: props.onRefreshModels }}
      commands={{
        startChat: props.onStartChat,
        create: props.onCreate,
        save: (agent, settings) => props.onSave(agent.id, agent.draftVersion, settings),
        publish: (agent) => props.onPublish(agent.id, agent.draftVersion),
      }}
    />
  )
}

interface AgentCatalogProps<Agent extends MockAgent> {
  editsState?:EditsState
  agents: readonly Agent[]
  projectId?: string
  inspectorHost?: HTMLElement | null
  catalogState?: { loading?: boolean; error?: string; onRefresh?: () => void }
  modelSource?: AgentModelSource
  commands: {
    startChat?(revisionId: string): void
    create(): Agent | Promise<Agent>
    save(agent: Agent, settings: AgentSettings): Agent | Promise<Agent>
    publish(agent: Agent, settings: AgentSettings): Agent | Promise<Agent>
  }
}

type PendingOperation = 'create' | 'save' | 'publish'
type AgentNotice = { kind: 'saved' } | { kind: 'published' | 'alreadyPublished'; number: number }

function commandError(error: unknown, fallback: string): string {
  return error instanceof Error
    ? error.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '')
    : fallback
}

function AgentCatalog<Agent extends MockAgent>({ agents, projectId, inspectorHost, catalogState, modelSource, commands, editsState }: AgentCatalogProps<Agent>) {
  const { locale } = useInterfaceLocale()
  const text = agentCatalogText[locale]
  const [selectedId, setSelectedId] = useState<string>()
  const localEdits=useState<AgentEdits>({})
  const [edits,setEdits]=editsState??localEdits
  const [nameError, setNameError] = useState(false)
  const [notice, setNotice] = useState<AgentNotice>()
  const [focusNameFor, setFocusNameFor] = useState<string>()
  const [pending, setPending] = useState<PendingOperation>()
  const [operationError, setOperationError] = useState<string>()
  const inFlight = useRef(false)
  const selected = agents.find((agent) => agent.id === selectedId) ?? agents[0]
  const settings = selected === undefined ? undefined : edits[selected.id] ?? selected.draft
  const latest = selected?.revisions.at(-1)
  const dirty = selected !== undefined && settings !== undefined && !equalSettings(settings, selected.draft)
  // Skill candidate IDs and their frozen snapshots differ. Compare the source draft version.
  const production = catalogState !== undefined
  const unpublished = latest !== undefined && settings !== undefined && (dirty ||
    (latest.draftVersion!==undefined && selected && 'draftVersion' in selected
      ? selected.draftVersion!==latest.draftVersion : !equalAgentFields(settings,latest.settings)))
  const mcpCatalog = useMcpCatalog(production)
  const working = pending !== undefined || Boolean(catalogState?.loading)
  const cannotEdit = working || Boolean(catalogState?.error)
  const needsSave = production && dirty
  const startHint = !projectId ? text.chooseProject
    : latest && unpublished ? text.publishedOnly(latest.name, latest.number)
    : latest?.settings.skillSnapshotIds?.length ? text.pinnedSkills : undefined

  function chooseAgent(id: string) {
    setSelectedId(id)
    setNameError(false)
    setNotice(undefined)
    setOperationError(undefined)
    setFocusNameFor(undefined)
  }

  async function runOperation(kind: PendingOperation, run: () => Promise<void>) {
    if (cannotEdit || inFlight.current) return
    inFlight.current = true
    setPending(kind)
    setNotice(undefined)
    setOperationError(undefined)
    try {
      await run()
    } catch (error) {
      setOperationError(commandError(error, text.failed))
    } finally {
      inFlight.current = false
      setPending(undefined)
    }
  }

  function addAgent() {
    void runOperation('create', async () => {
      const agent = await commands.create()
      chooseAgent(agent.id)
      setFocusNameFor(agent.id)
    })
  }

  function edit(next: AgentSettings) {
    if (selected === undefined) return
    setEdits((current) => ({ ...current, [selected.id]: next }))
    setNotice(undefined)
    if (next.name.trim()) setNameError(false)
  }

  function commit(publish: boolean) {
    if (selected === undefined || settings === undefined || cannotEdit || (publish && needsSave)) return
    const draft = { ...settings, name: settings.name.trim(), description: settings.description.trim() }
    if (!draft.name) {
      setNameError(true)
      return
    }

    if (publish && latest !== undefined && !unpublished) {
      setNotice({ kind: 'alreadyPublished', number: latest.number })
      return
    }

    void runOperation(publish ? 'publish' : 'save', async () => {
      const updated = await (publish ? commands.publish(selected, draft) : commands.save(selected, draft))
      const revision = publish ? updated.revisions.at(-1) : undefined
      if (publish && revision === undefined) throw new Error(text.missingRevision)
      setEdits((current) => {
        const next = { ...current }
        delete next[updated.id]
        return next
      })
      setNotice(revision === undefined ? { kind: 'saved' } : { kind: 'published', number: revision.number })
    })
  }

  const tools = settings && (
    <AgentToolsEditor settings={settings} production={production} disabled={cannotEdit}
      mcpCatalog={production ? mcpCatalog : undefined} onChange={edit} />
  )
  const separateTools = inspectorHost !== undefined
  const noticeText = notice?.kind === 'saved' ? text.saved : notice && text[notice.kind](notice.number)
  return (
    <section className="agent-catalog" aria-labelledby="agents-title">
      <header className="agent-catalog-heading">
        <div>
          <h1 id="agents-title">{text.title}</h1>
          <p>{text.description}</p>
        </div>
        <Button
          className="button button-primary"
          leftSection={<span aria-hidden="true">＋</span>}
          onClick={addAgent}
          disabled={cannotEdit}
        >
          {pending === 'create' ? text.creating : text.create}
        </Button>
      </header>
      {(catalogState?.error || operationError) && (
        <div className="agent-catalog-error">
          <p role="alert">{catalogState?.error ?? operationError}</p>
          {catalogState?.onRefresh && (
            <Button className="button button-quiet" variant="default" disabled={working} onClick={catalogState.onRefresh}>
              {text.refresh}
            </Button>
          )}
        </div>
      )}
      <div className="agent-catalog-main">
        <nav className="agent-list" aria-label={text.global}>
          <h2>{text.global}</h2>
          {catalogState?.loading && <p className="agent-context-note" role="status">{text.loadingCatalog}</p>}
          {agents.length === 0 && !catalogState?.loading && !catalogState?.error && (
            <p className="agent-context-note">{text.empty}</p>
          )}
          <ul>
            {agents.map((agent) => {
              const published = agent.revisions.at(-1)
              return (
                <li key={agent.id}>
                  <button
                    className="agent-list-button"
                    type="button"
                    aria-current={agent.id === selected?.id ? 'true' : undefined}
                    onClick={() => chooseAgent(agent.id)}
                    disabled={pending !== undefined}
                  >
                    <AgentAvatar avatar={agent.draft.avatar} tone={agent.draft.avatarTone} name={agent.name} size="small" />
                    <span className="agent-list-title">{edits[agent.id]?.name || agent.name || text.unnamed}</span>
                    <span className="agent-list-state">{published ? `v${published.number}` : text.draft}
                      {edits[agent.id]&&!equalSettings(edits[agent.id],agent.draft)&&' · '+text.unsaved}</span>
                  </button>
                </li>
              )
            })}
          </ul>
        </nav>
        {settings === undefined ? (
          <div className="agent-empty">
            {catalogState?.loading ? text.loading : catalogState?.error ? text.unavailable : text.createHint}
          </div>
        ) : (
          <div className={separateTools ? 'agent-edit-area' : 'agent-edit-area agent-edit-area-with-tools'}>
            <div className="agent-edit-card">
              <header className="agent-editor-heading" data-chat-launch={latest && commands.startChat ? true : undefined}>
                <AgentAvatar avatar={settings.avatar} tone={settings.avatarTone} name={settings.name} size="large" />
                <div>
                  <h2>{settings.name.trim() || text.unnamed}</h2>
                  <p className="agent-context-note">
                    <span className="agent-state-chip">
                      {latest === undefined ? text.draft : text.current(latest.number)}
                    </span>
                    {unpublished && <span className="agent-state-chip agent-state-chip-draft">{text.draft}</span>}
                    {dirty && ` ${text.unsaved}`}
                  </p>
                </div>
                {production && latest && commands.startChat && <>
                  <Button
                    type="button"
                    className="button button-primary agent-start-chat"
                    aria-label={text.newChat(latest.number)}
                    title={text.chatWith(latest.name, latest.number)}
                    aria-describedby={startHint ? 'agent-start-hint' : undefined}
                    disabled={cannotEdit || !projectId}
                    onClick={() => commands.startChat?.(latest.id)}
                  >
                    {text.newChat(latest.number)}
                  </Button>
                  {startHint && <p className="agent-context-note agent-start-hint" id="agent-start-hint">{startHint}</p>}
                </>}
              </header>
              <AgentSettingsEditor
                key={selected?.id}
                settings={settings}
                nameError={nameError ? text.nameRequired : null}
                focusName={selected?.id === focusNameFor}
                disabled={cannotEdit}
                modelSource={modelSource}
                onChange={edit}
              />
              {production && <AgentSkillCatalog key={`${selected?.id}:${projectId ?? ''}`} projectId={projectId}
                selected={settings.skillCandidateIds ?? []} disabled={cannotEdit}
                onChange={ids => edit({ ...settings, skillCandidateIds: ids.length ? ids : undefined })} />}
              {production && <McpCatalogEditor catalog={mcpCatalog} disabled={cannotEdit} />}
              <footer className="agent-editor-actions">
                <p className="agent-editor-notice" role="status">
                  {noticeText ?? (needsSave ? text.saveFirst : undefined)}
                </p>
                <div className="agent-action-buttons">
                  <Button
                    className="button button-quiet"
                    variant="default"
                    disabled={cannotEdit || (production && !dirty)}
                    onClick={() => commit(false)}
                  >
                    {pending === 'save' ? text.saving : text.save}
                  </Button>
                  <Button
                    className="button button-primary"
                    disabled={cannotEdit || needsSave || (production && !settings.name.trim())}
                    onClick={() => commit(true)}
                  >
                    {pending === 'publish' ? text.publishing : text.publish}
                  </Button>
                </div>
              </footer>
              {selected && <AgentRevisions revisions={selected.revisions} modelSource={modelSource}
                exportEnabled={production} mcpGrants={production ? mcpCatalog.tools : undefined}
                skills={production ? { projectId } : undefined} />}
            </div>
            {!separateTools && tools}
          </div>
        )}
      </div>
      {inspectorHost != null && tools && createPortal(tools, inspectorHost)}
    </section>
  )
}
