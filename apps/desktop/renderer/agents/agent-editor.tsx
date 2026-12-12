import { Button, Checkbox, NativeSelect, Textarea, TextInput } from '@mantine/core'
import { useState } from 'react'
import type { McpToolGrant } from '../../../../packages/contracts/mcp'
import { McpRevisionTools, McpToolSelection, type useMcpCatalog } from './mcp-catalog-editor'
import { AGENT_PI_TOOLS, AGENT_PROJECT_TOOLS, ASK_HUMAN_CAPABILITY, BROWSER_INPUT_CAPABILITY, BROWSER_TOOL_CAPABILITY,
  PI_THINKING_LEVELS, type PiModel } from '../../../../packages/contracts'
import { SUBAGENT_CAPABILITY } from '../../../../packages/contracts/subagent'
import { RevisionExport } from '../revision-export'
import { useInterfaceLocale } from '../locale-provider'
import { agentEditorText, agentToolText } from './agent-messages'
import { SkillRevisionList } from './skill-catalog'
import { skillMessages } from './skill-messages'
import type { AgentRevision, AgentSettings, AvatarKind, AvatarTone } from './agent-config'

const fieldClassNames = { input: 'agent-input', label: 'agent-input-label', error: 'agent-input-error' }

export function AgentAvatar({
  avatar,
  tone,
  name,
  size,
}: {
  avatar: AvatarKind
  tone: AvatarTone
  name: string
  size?: 'small' | 'large'
}) {
  const { locale } = useInterfaceLocale()
  const initials = Array.from(name.trim()).slice(0, 2).join('').toLocaleUpperCase(locale) || agentEditorText[locale].initial
  return (
    <span className="agent-avatar" data-avatar={avatar} data-tone={tone} data-size={size} aria-hidden="true">
      {avatar === 'initials' ? initials : <span className="agent-avatar-shape" />}
    </span>
  )
}

interface AgentEditorProps {
  settings: AgentSettings
  nameError: string | null
  focusName?: boolean
  disabled?: boolean
  modelSource?: AgentModelSource
  onChange(next: AgentSettings): void
}

export interface AgentModelSource {
  models: readonly PiModel[]
  loading: boolean
  error?: string
  onRefresh(): void
}

function supportsThinking(model: string, modelSource: AgentModelSource | undefined): boolean {
  return modelSource === undefined || model === 'default' || modelSource.models.some((candidate) => (
    candidate.id === model && candidate.thinking
  ))
}

function modelChoices(model: string, modelSource: AgentModelSource | undefined, text: typeof agentEditorText.ru) {
  if (modelSource === undefined) return [
    { value: 'default', label: text.defaultModel, disabled: false },
    { value: 'fast', label: text.fastModel, disabled: false },
    { value: 'coding', label: text.codingModel, disabled: false },
  ]
  const choices: { value: string; label: string; disabled?: boolean }[] = [
    { value: 'default', label: text.defaultModel },
    ...modelSource.models.map(({ id, name }) => ({ value: id, label: name === id ? id : `${name} · ${id}` })),
  ]
  if (!choices.some(({ value }) => value === model)) {
    choices.push({ value: model, label: `${model} · ${text.modelUnavailable}`, disabled: true })
  }
  return choices
}

export function AgentSettingsEditor({ settings, nameError, focusName, disabled, modelSource, onChange }: AgentEditorProps) {
  const { locale } = useInterfaceLocale()
  const text = agentEditorText[locale]
  const avatarOptions = Object.keys(text.avatars) as AvatarKind[]
  const avatarTones = Object.keys(text.tones) as AvatarTone[]
  const defaultThinking = { value: 'default', label: text.levels.default }
  const thinkingOptions = [defaultThinking, ...PI_THINKING_LEVELS.map(value => ({ value, label: text.levels[value] }))]
  const canThink = supportsThinking(settings.model, modelSource)
  const allowedThinking: { value: string; label: string; disabled?: boolean }[] = canThink ? thinkingOptions : [defaultThinking]
  const currentThinking = allowedThinking.some(({ value }) => value === settings.thinking)
    ? allowedThinking
    : [...allowedThinking, {
        value: settings.thinking,
        label: `${thinkingOptions.find(({ value }) => value === settings.thinking)?.label ?? settings.thinking} · ${text.unavailable}`,
        disabled: true,
      }]
  return (
    <fieldset className="agent-settings" disabled={disabled}>
      <section className="agent-editor-section" aria-labelledby="agent-main-heading">
        <h3 id="agent-main-heading">{text.main}</h3>
        <div className="agent-avatar-picker" role="group" aria-label={text.avatar}>
          {avatarOptions.map(value => (
            <button
              type="button"
              key={value}
              className="agent-avatar-choice"
              aria-label={text.avatars[value]}
              aria-pressed={settings.avatar === value}
              title={text.avatars[value]}
              onClick={() => onChange({ ...settings, avatar: value })}
            >
              <AgentAvatar avatar={value} tone={settings.avatarTone} name={settings.name} />
            </button>
          ))}
        </div>
        <div className="agent-avatar-palette" role="group" aria-label={text.tone}>
          {avatarTones.map(value => (
            <button
              type="button"
              key={value}
              className="agent-avatar-tone"
              data-tone={value}
              aria-label={text.tones[value]}
              aria-pressed={settings.avatarTone === value}
              title={text.tones[value]}
              onClick={() => onChange({ ...settings, avatarTone: value })}
            />
          ))}
        </div>
        <TextInput spellCheck={true}
          label={text.name}
          placeholder={text.nameHint}
          required
          autoFocus={focusName}
          maxLength={80}
          value={settings.name}
          error={nameError}
          classNames={fieldClassNames}
          onChange={(event) => onChange({ ...settings, name: event.currentTarget.value })}
        />
        <Textarea spellCheck={true}
          label={text.description}
          placeholder={text.descriptionHint}
          rows={2}
          maxLength={320}
          value={settings.description}
          classNames={fieldClassNames}
          onChange={(event) => onChange({ ...settings, description: event.currentTarget.value })}
        />
      </section>
      <section className="agent-editor-section" aria-labelledby="agent-model-heading">
        <div className="agent-editor-section-heading">
          <h3 id="agent-model-heading">{text.models}</h3>
          {modelSource && (
            <Button
              className="button button-small button-quiet agent-tool-preset"
              variant="default"
              disabled={disabled || modelSource.loading}
              onClick={modelSource.onRefresh}
            >
              {text.refreshModels}
            </Button>
          )}
        </div>
        <div className="agent-model-fields">
          <NativeSelect
            label={text.model}
            data={modelChoices(settings.model, modelSource, text)}
            value={settings.model}
            classNames={fieldClassNames}
            onChange={(event) => {
              const model = event.currentTarget.value
              onChange({ ...settings, model, thinking: supportsThinking(model, modelSource) ? settings.thinking : defaultThinking.value })
            }}
          />
          <NativeSelect
            label={text.thinking}
            data={currentThinking}
            value={settings.thinking}
            classNames={fieldClassNames}
            onChange={(event) => onChange({ ...settings, thinking: event.currentTarget.value })}
          />
        </div>
        {modelSource?.loading && <p className="agent-context-note" role="status">{text.loadingModels}</p>}
        {!modelSource?.loading && modelSource?.error && (
          <p className="agent-context-note agent-error-text" role="alert">{modelSource.error}</p>
        )}
        {modelSource && !modelSource.loading && !modelSource.error && modelSource.models.length === 0 && (
          <p className="agent-context-note">{text.noModels}</p>
        )}
        {modelSource && !canThink && modelSource.models.some(({ id }) => id === settings.model) && (
          <p className="agent-context-note">{text.noThinking}</p>
        )}
      </section>
      <section className="agent-editor-section" aria-labelledby="agent-instructions-heading">
        <h3 id="agent-instructions-heading">{text.instructions}</h3>
        <Textarea spellCheck={true}
          aria-label={text.systemInstructions}
          placeholder={text.instructionsHint}
          rows={6}
          maxLength={8_192}
          value={settings.instructions}
          classNames={fieldClassNames}
          onChange={(event) => onChange({ ...settings, instructions: event.currentTarget.value })}
        />
      </section>
    </fieldset>
  )
}

function updateOption(values: readonly string[], value: string, checked: boolean): readonly string[] {
  return checked ? [...values, value] : values.filter((item) => item !== value)
}

export function AgentToolsEditor({
  settings,
  disabled = false,
  production,
  mcpCatalog,
  onChange,
}: Pick<AgentEditorProps, 'settings' | 'disabled' | 'onChange'> & { production: boolean; mcpCatalog?: ReturnType<typeof useMcpCatalog> }) {
  const { locale } = useInterfaceLocale()
  const text = agentToolText[locale]
  const checkboxClasses = { label: 'agent-tool-label', description: 'agent-tool-description' }
  const toolIds = [...AGENT_PI_TOOLS, ...AGENT_PROJECT_TOOLS]
  function setFileTools(write: boolean) {
    const selected = [...AGENT_PI_TOOLS, ...(write ? ['edit', 'write'] : [])]
    const other = settings.piTools.filter(id => !AGENT_PI_TOOLS.some(tool => tool === id) && id !== 'edit' && id !== 'write')
    onChange({ ...settings, piTools: production ? [...selected, ...other] : selected })
  }
  return (
    <aside className="agent-tools" aria-labelledby="agent-tools-title">
      <h3 id="agent-tools-title">{text.access}</h3>
      <p className="agent-context-note">
        {production ? text.production : text.demo}
      </p>
      <div className="agent-tool-presets" role="group" aria-label={text.presets}>
        <Button
          className="button button-small button-quiet agent-tool-preset"
          variant="default"
          disabled={disabled}
          onClick={() => setFileTools(false)}
        >
          {production ? (locale === 'ru' ? 'Чтение файлов' : 'Read files') : text.readOnly}
        </Button>
        <Button
          className="button button-small button-quiet agent-tool-preset"
          variant="default"
          disabled={disabled}
          onClick={() => setFileTools(true)}
        >
          {production ? (locale === 'ru' ? 'Чтение и запись' : 'Read and write') : text.files}
        </Button>
      </div>
      <fieldset className="agent-tool-group">
        <legend>{text.pi} <span>· {settings.piTools.length}</span></legend>
        {toolIds.map(id => {
          const effect = id === 'powershell' ? text.runEffect : id === 'edit' || id === 'write' ? text.writeEffect : undefined
          return (
            <Checkbox
              key={id}
              label={<><code>{id}</code>{effect && <span className="agent-tool-effect">{effect}</span>}</>}
              description={text.descriptions[id]}
              checked={settings.piTools.includes(id)}
              disabled={disabled}
              classNames={checkboxClasses}
              onChange={(event) => onChange({
                ...settings,
                piTools: updateOption(settings.piTools, id, event.currentTarget.checked),
              })}
            />
          )
        })}
      </fieldset>
      {production && <fieldset className="agent-tool-group">
        <legend>{text.browser}</legend>
        <Checkbox
          classNames={checkboxClasses}
          label={text.observe}
          description={text.observeHint}
          disabled={disabled}
          checked={settings.piTools.includes(BROWSER_TOOL_CAPABILITY)}
          onChange={event => {
            const checked = event.currentTarget.checked
            const tools = checked ? settings.piTools : settings.piTools.filter(tool => tool !== BROWSER_INPUT_CAPABILITY)
            onChange({ ...settings, piTools: updateOption(tools, BROWSER_TOOL_CAPABILITY, checked) })
          }}
        />
        <Checkbox
          classNames={checkboxClasses}
          label={text.input}
          description={text.inputHint}
          disabled={disabled || !settings.piTools.includes(BROWSER_TOOL_CAPABILITY)}
          checked={settings.piTools.includes(BROWSER_INPUT_CAPABILITY)}
          onChange={event => onChange({ ...settings, piTools: updateOption(settings.piTools, BROWSER_INPUT_CAPABILITY, event.currentTarget.checked) })}
        />
      </fieldset>}
      {production && <fieldset className="agent-tool-group">
        <legend>{text.interaction}</legend>
        <Checkbox classNames={checkboxClasses} label={text.ask}
          description={text.askHint}
          disabled={disabled} checked={settings.piTools.includes(ASK_HUMAN_CAPABILITY)}
          onChange={event => onChange({ ...settings, piTools: updateOption(settings.piTools, ASK_HUMAN_CAPABILITY, event.currentTarget.checked) })} />
      </fieldset>}
      {production && <fieldset className="agent-tool-group">
        <legend>{text.delegation}</legend>
        <Checkbox
          classNames={checkboxClasses}
          label={text.subagent}
          description={text.subagentHint}
          disabled={disabled}
          checked={settings.piTools.includes(SUBAGENT_CAPABILITY)}
          onChange={event => onChange({
            ...settings,
            piTools: updateOption(settings.piTools, SUBAGENT_CAPABILITY, event.currentTarget.checked),
          })}
        />
      </fieldset>}
      {mcpCatalog && <McpToolSelection catalog={mcpCatalog} selected={settings.mcpTools} disabled={disabled}
        onChange={mcpTools => onChange({ ...settings, mcpTools })} />}
      {!production && <fieldset className="agent-tool-group">
        <legend>MCP <span>· {settings.mcpTools.length}</span></legend>
        {Object.entries(text.mcp).map(([id, { label, description }]) => (
          <Checkbox
            key={id}
            label={label}
            description={description}
            checked={settings.mcpTools.includes(id)}
            disabled={disabled}
            classNames={checkboxClasses}
            onChange={(event) => onChange({
              ...settings,
              mcpTools: updateOption(settings.mcpTools, id, event.currentTarget.checked),
            })}
          />
        ))}
      </fieldset>}
    </aside>
  )
}

export function AgentRevisions({
  revisions,
  modelSource,
  exportEnabled,
  mcpGrants,
  skills,
}: {
  revisions: readonly AgentRevision[]
  modelSource?: AgentModelSource
  exportEnabled?: boolean
  mcpGrants?: readonly McpToolGrant[]
  skills?: { projectId?: string }
}) {
  const { locale } = useInterfaceLocale()
  const text = agentEditorText[locale]
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set())
  const [revoked, setRevoked] = useState<ReadonlySet<string>>(() => new Set())
  if (revisions.length === 0) return null
  return (
    <section className="agent-editor-section agent-revisions" aria-labelledby="agent-revisions-heading">
      <h3 id="agent-revisions-heading">{text.revisions}</h3>
      {revisions.slice().reverse().map(({ id, number, name, settings }) => (
        <details key={id} onToggle={skills && settings.skillSnapshotIds?.length ? event => {
          const open = event.currentTarget.open
          setExpanded(current => {
            if (current.has(id) === open) return current
            const next = new Set(current)
            if (open) next.add(id)
            else next.delete(id)
            return next
          })
        } : undefined}>
          <summary><span className="agent-revision-number">v{number}</span> {name}</summary>
          <dl>
            {settings.description && <><dt>{text.description}</dt><dd>{settings.description}</dd></>}
            <dt>{text.model}</dt>
            <dd>{modelChoices(settings.model, modelSource, text).find((option) => option.value === settings.model)?.label}</dd>
            <dt>{text.revisionThinking}</dt>
            <dd>{Object.entries(text.levels).find(([value]) => value === settings.thinking)?.[1] ?? settings.thinking}</dd>
            <dt>{agentToolText[locale].pi}</dt>
            <dd>{settings.piTools.length ? settings.piTools.join(', ') : text.noTools}</dd>
            <dt>MCP</dt>
            <dd>{mcpGrants ? <McpRevisionTools ids={settings.mcpTools} tools={mcpGrants} /> : settings.mcpTools.length
              ? Object.entries(agentToolText[locale].mcp).filter(([id]) => settings.mcpTools.includes(id)).map(([, tool]) => tool.label).join(', ')
              : text.noServers}</dd>
            {skills && !!settings.skillSnapshotIds?.length && <>
              <dt>{skillMessages[locale].pinned}</dt>
              <dd>{expanded.has(id) && <SkillRevisionList key={skills.projectId ?? ''} projectId={skills.projectId}
                snapshotIds={settings.skillSnapshotIds} revokedIds={revoked} onRevoked={id => setRevoked(current => new Set([...current, id]))} />}</dd>
            </>}
            {settings.instructions && <><dt>{text.instructions}</dt><dd className="agent-revision-instructions">{settings.instructions}</dd></>}
          </dl>
          {exportEnabled && <RevisionExport request={{ kind: 'agent', revisionId: id }} />}
        </details>
      ))}
    </section>
  )
}
