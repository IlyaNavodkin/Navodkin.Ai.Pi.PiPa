import { Button, Checkbox, NumberInput, NativeSelect, Textarea, TextInput } from '@mantine/core'
import { useState } from 'react'
import type { McpToolGrant } from '../../../../packages/contracts/mcp'
import { McpRevisionTools, McpToolSelection, type useMcpCatalog } from './mcp-catalog-editor'
import { AGENT_PI_TOOLS, CHAT_PROJECT_TOOLS, ASK_HUMAN_CAPABILITY, BROWSER_INPUT_CAPABILITY, BROWSER_TOOL_CAPABILITY,
  PI_THINKING_LEVELS, type PiModel } from '../../../../packages/contracts'
import { SUBAGENT_CAPABILITY } from '../../../../packages/contracts/subagent'
import { RevisionExport } from '../revision-export'
import { useInterfaceLocale } from '../locale-provider'
import { agentEditorText, agentToolText } from './agent-messages'
import { SkillRevisionList } from './skill-catalog'
import { skillMessages } from './skill-messages'
import type { AgentRevision, AgentSettings } from './agent-config'

import { MascotEditor } from './mascot-editor'

const fieldClassNames = { input: 'agent-input', label: 'agent-input-label', error: 'agent-input-error' }

interface AgentEditorProps {
  settings: AgentSettings
  nameError: string | null
  focusName?: boolean
  disabled?: boolean
  modelSource: AgentModelSource
  onChange(next: AgentSettings): void
}

export interface AgentModelSource {
  models: readonly PiModel[]
  loading: boolean
  error?: string
  onRefresh(): void
}

function supportsThinking(model: string, modelSource: AgentModelSource): boolean {
  return model === 'default' || modelSource.models.some((candidate) => (
    candidate.id === model && candidate.thinking
  ))
}

function modelChoices(model: string, modelSource: AgentModelSource, text: typeof agentEditorText.ru) {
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
        <div className="agent-model-fields">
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
        </div>
      </section>
      <section className="agent-editor-section" aria-labelledby="agent-model-heading">
        <div className="agent-editor-section-heading">
          <h3 id="agent-model-heading">{text.models}</h3>
          <Button
            className="button button-small button-quiet agent-tool-preset"
            variant="default"
            disabled={disabled || modelSource.loading}
            onClick={modelSource.onRefresh}
          >
            {text.refreshModels}
          </Button>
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
        {modelSource.loading && <p className="agent-context-note" role="status">{text.loadingModels}</p>}
        {!modelSource.loading && modelSource.error && (
          <p className="agent-context-note agent-error-text" role="alert">{modelSource.error}</p>
        )}
        {!modelSource.loading && !modelSource.error && modelSource.models.length === 0 && (
          <p className="agent-context-note">{text.noModels}</p>
        )}
        {!canThink && modelSource.models.some(({ id }) => id === settings.model) && (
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
      <MascotEditor settings={settings} onChange={onChange}/>
    </fieldset>
  )
}

function updateOption(values: readonly string[], value: string, checked: boolean): readonly string[] {
  return checked ? [...values, value] : values.filter((item) => item !== value)
}

export function AgentToolsEditor({
  settings,
  disabled = false,
  mcpCatalog,
  onChange,
}: Pick<AgentEditorProps, 'settings' | 'disabled' | 'onChange'> & { mcpCatalog: ReturnType<typeof useMcpCatalog> }) {
  const { locale } = useInterfaceLocale()
  const text = agentToolText[locale]
  const checkboxClasses = { label: 'agent-tool-label', description: 'agent-tool-description' }
  const platform = window.piPa?.platform
  const toolIds = [...AGENT_PI_TOOLS, ...CHAT_PROJECT_TOOLS.filter(id =>
    id === 'bash' ? platform === 'darwin' : id !== 'powershell' || platform === 'win32')]
  function setFileTools(write: boolean) {
    const selected = [...AGENT_PI_TOOLS, ...(write ? ['edit', 'write'] : [])]
    const other = settings.piTools.filter(id => !AGENT_PI_TOOLS.some(tool => tool === id) && id !== 'edit' && id !== 'write')
    onChange({ ...settings, piTools: [...selected, ...other] })
  }
  return (
    <aside className="agent-tools" aria-labelledby="agent-tools-title">
      <h3 id="agent-tools-title">{text.access}</h3>
      <p className="agent-context-note">
        {text.production}
      </p>
      <div className="agent-tool-presets" role="group" aria-label={text.presets}>
        <Button
          className="button button-small button-quiet agent-tool-preset"
          variant="default"
          disabled={disabled}
          onClick={() => setFileTools(false)}
        >
          {text.readOnly}
        </Button>
        <Button
          className="button button-small button-quiet agent-tool-preset"
          variant="default"
          disabled={disabled}
          onClick={() => setFileTools(true)}
        >
          {text.files}
        </Button>
      </div>
      <fieldset className="agent-tool-group">
        <legend>{text.pi} <span>· {settings.piTools.length}</span></legend>
        {toolIds.map(id => {
          const effect = id === 'powershell' || id === 'bash' ? text.runEffect : id === 'edit' || id === 'write' ? text.writeEffect : undefined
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
      <fieldset className="agent-tool-group">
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
      </fieldset>
      <fieldset className="agent-tool-group">
        <legend>{text.interaction}</legend>
        <Checkbox classNames={checkboxClasses} label={text.ask}
          description={text.askHint}
          disabled={disabled} checked={settings.piTools.includes(ASK_HUMAN_CAPABILITY)}
          onChange={event => onChange({ ...settings, piTools: updateOption(settings.piTools, ASK_HUMAN_CAPABILITY, event.currentTarget.checked) })} />
      </fieldset>
      <fieldset className="agent-tool-group">
        <legend>{text.delegation}</legend>
        <Checkbox classNames={checkboxClasses} disabled={disabled}
          label={locale === 'ru' ? 'Создавать схемы из чата' : 'Design workflows in chat'}
          description={locale === 'ru' ? 'Только предложения в Work. Публикацию и запуск подтверждаете вы.' : 'Work proposals only. You confirm publishing and running.'}
          checked={settings.piTools.includes('workflow_design')}
          onChange={event => onChange({...settings, piTools: updateOption(settings.piTools, 'workflow_design', event.currentTarget.checked)})} />
        <Checkbox
          classNames={checkboxClasses}
          label={locale === 'ru' ? 'Предлагать новых агентов в чате' : 'Propose new agents in chat'}
          description={locale === 'ru' ? 'В Work можно подготовить одного или нескольких агентов без схемы. Публикацию подтверждаете вы.' : 'Design individual agents in Work. Only you can publish them.'}
          disabled={disabled}
          checked={settings.piTools.includes('agent_design')}
          onChange={event => onChange({...settings, piTools: updateOption(settings.piTools, 'agent_design', event.currentTarget.checked)})}
        />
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
        {settings.piTools.includes(SUBAGENT_CAPABILITY) && <NumberInput
          label={locale === 'ru' ? 'Максимум субагентов за ответ' : 'Maximum subagents per reply'}
          placeholder={locale === 'ru' ? 'Без ограничений' : 'Unlimited'}
          min={1} max={Number.MAX_SAFE_INTEGER} allowDecimal={false} allowNegative={false} clampBehavior="strict"
          disabled={disabled} value={settings.maxSubagents ?? ''}
          onChange={value => {
            if (value === '') {
              const { maxSubagents: _limit, ...rest } = settings
              onChange(rest)
            } else if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0)
              onChange({ ...settings, maxSubagents: value })
          }} />}
      </fieldset>
      <McpToolSelection catalog={mcpCatalog} selected={settings.mcpTools} disabled={disabled}
        onChange={mcpTools => onChange({ ...settings, mcpTools })} />
    </aside>
  )
}

export function AgentRevisions({
  revisions,
  modelSource,
  mcpGrants,
  skills,
}: {
  revisions: readonly AgentRevision[]
  modelSource: AgentModelSource
  mcpGrants: readonly McpToolGrant[]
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
            <dd><McpRevisionTools ids={settings.mcpTools} tools={mcpGrants} /></dd>
            {skills && !!settings.skillSnapshotIds?.length && <>
              <dt>{skillMessages[locale].pinned}</dt>
              <dd>{expanded.has(id) && <SkillRevisionList key={skills.projectId ?? ''} projectId={skills.projectId}
                snapshotIds={settings.skillSnapshotIds} revokedIds={revoked} onRevoked={id => setRevoked(current => new Set([...current, id]))} />}</dd>
            </>}
            {settings.instructions && <><dt>{text.instructions}</dt><dd className="agent-revision-instructions">{settings.instructions}</dd></>}
          </dl>
          <RevisionExport request={{ kind: 'agent', revisionId: id }} />
        </details>
      ))}
    </section>
  )
}
