import {configPhase,modelMatches} from './ui/chat-state'
import {Icon} from './ui/lucide'
import { Button, NativeSelect,TextInput } from '@mantine/core'
import { useRef, useState, type FormEvent } from 'react'
import { configurationNeedsChoice, PI_THINKING_LEVELS, type Conversation, type PiModel } from '../../../packages/contracts'
import { chatMessages, type ChatMessages } from './chat-messages'
import { useInterfaceLocale } from './locale-provider'

interface ModelPreference { model: string; thinking: string }

export interface ChatSettingsSource {
  models: readonly PiModel[]
  loading: boolean
  error?: string
  inherited?: ModelPreference
  onLoad(): void
  onRefresh(): void
  onSave(conversationId: string, expectedVersion: number, model: string, thinking: string, retry?: true): Promise<void>
}

interface ChatSettingsProps {
  conversation: Conversation
  source: ChatSettingsSource
  connected: boolean
  busy: boolean
}

const thinkingLevels = ['default', ...PI_THINKING_LEVELS] as const

function displayPreference(preference: ModelPreference | undefined, models: readonly PiModel[], labels: ChatMessages['settings']): string {
  if (!preference?.model || preference.model === 'default') return labels.defaultModel
  const model = models.find(item => item.id === preference.model)?.name ?? preference.model
  const thinking = thinkingLevels.find(level => level === preference.thinking)
  return thinking && thinking !== 'default' ? `${model} · ${labels.levels[thinking]}` : model
}

export function ChatSettings({ conversation, source, connected, busy }: ChatSettingsProps) {
  const { locale } = useInterfaceLocale()
  const labels = chatMessages[locale].settings
  const config = conversation.config
  const effective = config ?? source.inherited
  const [model, setModel] = useState(effective?.model && effective.model !== 'default' ? effective.model : '')
  const [thinking, setThinking] = useState(effective?.thinking ?? 'default')
  const [query,setQuery]=useState('')
  const [limit,show]=useState(40)
  const [keyboard,setKeyboard]=useState(0)
  const catalog=useRef<HTMLDivElement>(null)
  const search=useRef<HTMLInputElement>(null)
  const ru=locale==='ru'
  const phase=configPhase(conversation)
  const [error, setError] = useState<{ message?: string }>()
  const [saving, setSaving] = useState(false)
  const savingNow = useRef(false)
  const selectedModel = source.models.find(item => item.id === model)
  const levelSupported = selectedModel?.thinking || thinking === 'default' || thinking === 'off'
  const changed = !config || config.model !== model || config.thinking !== thinking
  const needsChoice = configurationNeedsChoice(conversation.configState)
  const canChange = connected && !busy && !saving && !conversation.runtimeBlocked
  const canSave = canChange && Boolean(selectedModel) && levelSupported && (changed || needsChoice)
  const applied = conversation.appliedConfig
  const restoreModel = applied && source.models.find(item => item.id === applied.model)
  const canRestore = canChange && needsChoice && restoreModel && applied &&
    (restoreModel.thinking || applied.thinking === 'off' || applied.thinking === 'default')
  const pending = config !== undefined && (applied?.version !== config.version || applied.model !== config.model
    || (config.thinking !== 'default' && applied.thinking !== config.thinking))
  const matches=modelMatches(source.models,query,model)
  const visibleModels=matches.slice(0,limit)
  const active=Math.max(0,Math.min(visibleModels.length-1,keyboard))
  function choose(item:PiModel){
    if(saving||!connected)return
    setModel(item.id);setError(undefined)
    if(!item.thinking)setThinking('default')
  }
  function focus(index:number){
    const next=Math.max(0,Math.min(visibleModels.length-1,index))
    setKeyboard(next);catalog.current?.querySelectorAll<HTMLButtonElement>('button[data-model-id]')[next]?.focus()
  }
  const thinkingOptions = thinkingLevels.map(value => ({ value, label: labels.levels[value] }))
  const allowedLevels = selectedModel?.thinking ? thinkingOptions : thinkingOptions.filter(item => item.value === 'default' || item.value === 'off')
  const levelData = allowedLevels.some(item => item.value === thinking) ? allowedLevels : [
    ...allowedLevels,
    { value: thinking, label: `${thinkingOptions.find(item => item.value === thinking)?.label ?? thinking} · ${labels.levelUnavailable}`, disabled: true },
  ]

  async function submitPreference(selection: ModelPreference, retry?: true) {
    if (savingNow.current) return
    savingNow.current = true
    setSaving(true)
    setError(undefined)
    try {
      await source.onSave(conversation.id, config?.version ?? 0, selection.model, selection.thinking, retry)
    } catch (failure) {
      setError({ message: failure instanceof Error ? failure.message : undefined })
    } finally {
      savingNow.current = false
      setSaving(false)
    }
  }

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    event.stopPropagation()
    if (canSave) void submitPreference({ model, thinking }, needsChoice && !changed ? true : undefined)
  }

  return (
    <form className="chat-settings" aria-label={labels.form} onSubmit={(event) => { void save(event) }}>
      <header className="pp-model-head"><strong>{ru?'Модель и глубина':'Model & reasoning'}</strong>
        <span data-ack={phase}>{phase==='confirmed'?(ru?'Подтверждено Pi':'Confirmed by Pi'):phase==='pending'?(ru?'Применяется':'Pending'):
          phase==='blocked'?(ru?'Проверьте настройки':'Check settings'):(ru?'По умолчанию':'Default')}</span>
      </header>
      <dl className="chat-settings-summary">
        <div>
          <dt>{labels.saved}</dt>
          <dd>{displayPreference(effective, source.models, labels)}</dd>
        </div>
        <div>
          <dt>{labels.applied}</dt>
          <dd>{applied ? displayPreference(applied, source.models, labels) : labels.checking}</dd>
        </div>
      </dl>
      {conversation.configState ? <p className={`chat-settings-status${needsChoice ? ' error-text' : ''}`} role={needsChoice ? 'alert' : 'status'}>
        {labels.configurationState[conversation.configState]}
      </p> : pending && <p className="chat-settings-status" role="status">{labels.pending}</p>}
      <TextInput size="xs" maxLength={100} spellCheck={false} label={locale==='ru'?'Поиск моделей':'Search models'}
        ref={search} autoFocus value={query} onChange={event=>{setQuery(event.currentTarget.value);setKeyboard(0);show(40)}}
        onKeyDown={event=>{
          if(event.nativeEvent.isComposing)return
          if(event.key==='ArrowDown'||event.key==='Enter'){
            event.preventDefault()
            if(visibleModels.length)focus(0)
          }
        }}/>
      <p className="pp-model-count">{ru?'Найдено':'Matches'}: {matches.length} · {ru?'↓ перейти к списку':'↓ focus list'}</p>
      <div className="chat-settings-fields">
        <div role="group" aria-label={labels.model} ref={catalog} className="pipa-model-catalog"
          onKeyDown={event=>{
            if(!(event.target as HTMLElement).closest('button[data-model-id]'))return
            const key=event.key
            if(!['Home','End','ArrowDown','ArrowUp'].includes(key))return
            event.preventDefault()
            if(key==='ArrowUp'&&active===0)search.current?.focus()
            else focus(key==='Home'?0:key==='End'?visibleModels.length-1:active+(key==='ArrowDown'?1:-1))
          }}>
          {visibleModels.map((item,index)=><button type="button" tabIndex={index===active?0:-1} onFocus={()=>setKeyboard(index)} key={item.id} data-model-id={item.id} aria-pressed={item.id===model}
            disabled={!connected||saving} onClick={()=>choose(item)}>
            <span className="pipa-model-dot" data-confirmed={item.id===applied?.model}/>
            <span><strong>{item.name}</strong>{item.id===model&&<Icon name="check" size={13}/>}
              <small>{item.provider??item.id.split('/')[0]}
                {item.contextWindow!==undefined&&' · '+item.contextWindow.toLocaleString(locale)+(locale==='ru'?' контекст':' context')}
                {item.thinking&&(locale==='ru'?' · размышление':' · reasoning')}
                {item.vision===true&&' · Vision'}
              </small></span>
          </button>)}
          {matches.length>limit&&<button type="button" onClick={()=>{show(value=>value+40);requestAnimationFrame(()=>catalog.current?.querySelectorAll<HTMLButtonElement>('button[data-model-id]')[limit]?.focus())}}>
            {ru?'Показать ещё':'Show more'} · {Math.min(40,matches.length-limit)}
          </button>}
          {!visibleModels.length&&query&&<p>{locale==='ru'?'Модели не найдены.':'No matching models.'}</p>}
          {model&&!selectedModel&&<p>{labels.modelUnavailable}: {model}</p>}
        </div>
        <NativeSelect
          label={labels.thinking}
          size="xs"
          data={levelData}
          value={thinking}
          disabled={!connected || saving || !selectedModel}
          onChange={event => setThinking(event.currentTarget.value)}
        />
      </div>
      {selectedModel&&<p className="chat-settings-status pp-model-selection">
        <strong>{ru?'Выбрано: ':'Selected: '}{selectedModel.name}</strong>{' · '}
        {selectedModel.provider??selectedModel.id.split('/')[0]}
        {selectedModel.contextWindow?(' · '+selectedModel.contextWindow.toLocaleString(locale)+(locale==='ru'?' контекст':' context')):''}
        {' · '}{selectedModel.thinking?(locale==='ru'?'размышление':'reasoning'):(locale==='ru'?'без размышления':'no reasoning')}
        {selectedModel.vision!==undefined&&(' · '+(selectedModel.vision?'Vision':locale==='ru'?'только текст':'text only'))}
      </p>}
      {source.loading && <p className="chat-settings-status" role="status">{labels.loading}</p>}
      {source.error && <p className="chat-settings-status error-text" role="alert">{source.error}</p>}
      {error && <p className="chat-settings-status error-text" role="alert">{error.message ?? labels.error}</p>}
      {!source.loading && !source.error && source.models.length === 0 && (
        <p className="chat-settings-status">{labels.noModels}</p>
      )}
      {busy && <p className="chat-settings-status">{labels.busy}</p>}
      <div className="chat-settings-actions">
        <Button
          type="button" className="button button-small button-quiet" variant="default"
          disabled={!connected || source.loading || saving} onClick={source.onRefresh}
        >
          {labels.refresh}
        </Button>
        {needsChoice && applied && <Button type="button" className="button button-small" variant="default" disabled={!canRestore}
          onClick={() => { void submitPreference(applied, config?.model === applied.model && config.thinking === applied.thinking ? true : undefined) }}>
          {labels.restoreConfirmed}
        </Button>}
        <Button type="submit" className="button button-small button-primary" disabled={!canSave}>
          {saving ? labels.saving : needsChoice && !changed ? labels.retryConfiguration : labels.save}
        </Button>
      </div>
    </form>
  )
}
