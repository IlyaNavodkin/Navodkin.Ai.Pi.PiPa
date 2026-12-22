import {modelMatches} from './ui/chat-state'
import { ThinkingSlider } from './ui/thinking-slider'
import {Icon} from './ui/lucide'
import { Button, Loader, TextInput } from '@mantine/core'
import { useRef, useState } from 'react'
import { configurationNeedsChoice, PI_THINKING_LEVELS, type Conversation, type PiModel } from '../../../packages/contracts'
import { chatMessages } from './chat-messages'
import { useInterfaceLocale } from './locale-provider'

interface ModelPreference { model: string; thinking: string }

export interface ChatSettingsSource {
  models: readonly PiModel[]
  loading: boolean
  error?: string
  inherited?: ModelPreference
  saving?: ModelPreference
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


function levelsFor(model?:PiModel) {
  return thinkingLevels.filter(level=>level==='default'||(model?.thinkingLevels
    ? model.thinkingLevels.includes(level) : level==='off'||Boolean(model?.thinking)))
}

export function ChatSettings({ conversation, source, connected, busy }: ChatSettingsProps) {
  const { locale } = useInterfaceLocale()
  const labels = chatMessages[locale].settings
  const config = conversation.config
  const effective = source.saving ?? config ?? source.inherited
  const model = effective?.model && effective.model !== 'default' ? effective.model : ''
  const thinking = effective?.thinking ?? 'default'
  const [query,setQuery]=useState('')
  const [limit,show]=useState(40)
  const [keyboard,setKeyboard]=useState(0)
  const catalog=useRef<HTMLDivElement>(null)
  const search=useRef<HTMLInputElement>(null)
  const slider=useRef<HTMLInputElement>(null)
  const ru=locale==='ru'
  const saving = !!source.saving
  const selectedModel = source.models.find(item => item.id === model)
  const [expanded,setCatalogOpen]=useState(!config)
  const catalogOpen = expanded || !selectedModel
  const levels=levelsFor(selectedModel)
  const levelSupported=levels.some(value=>value===thinking)
  const needsChoice = configurationNeedsChoice(conversation.configState)
  const canChange = connected && !busy && !conversation.runtimeBlocked && !conversation.queueRecovery
  const applied = conversation.appliedConfig
  const restoreModel = applied && source.models.find(item => item.id === applied.model)
  const canRestore = canChange && needsChoice && restoreModel && applied &&
    levelsFor(restoreModel).some(level=>level===applied.thinking)
  const matches=modelMatches(source.models,query,model)
  const visibleModels=matches.slice(0,limit)
  const active=Math.max(0,Math.min(visibleModels.length-1,keyboard))
  function choose(item:PiModel){
    if(!canChange)return
    const level=levelsFor(item).some(value=>value===thinking)?thinking:'default'
    submitPreference({model:item.id,thinking:level})
    setCatalogOpen(false)
    requestAnimationFrame(()=>slider.current?.focus({preventScroll:true}))
  }
  function focus(index:number){
    const next=Math.max(0,Math.min(visibleModels.length-1,index))
    setKeyboard(next);catalog.current?.querySelectorAll<HTMLButtonElement>('button[data-model-id]')[next]?.focus()
  }
  function submitPreference(selection: ModelPreference) {
    if(!canChange || !selection.model)return
    const same = selection.model===config?.model && selection.thinking===config.thinking
    if(same&&!needsChoice&&!saving)return
    void source.onSave(conversation.id,config?.version??0,selection.model,selection.thinking,
      same&&needsChoice&&!saving ? true : undefined)
  }

  if (source.loading && !source.models.length) return (
    <form className="chat-settings" aria-label={labels.form} aria-busy="true">
      <div className="pp-model-loading" role="status"><Loader size="xs" color="gray"/>{labels.loading}</div>
    </form>
  )

  return (
    <form className="chat-settings" aria-label={labels.form} onSubmit={event=>{event.preventDefault();event.stopPropagation()}}>
      <ThinkingSlider inputRef={slider} levels={levels} value={thinking} labels={labels}
        modelName={selectedModel?.name??(model||(ru?'Выберите модель':'Choose a model'))}
        expanded={catalogOpen} onToggle={()=>setCatalogOpen(!catalogOpen)}
        disabled={!canChange||!selectedModel} onChange={value=>submitPreference({model,thinking:value})}/>
      {selectedModel&&!source.loading&&!levelSupported&&<p role="alert" className="chat-settings-status error-text">{thinking} · {labels.levelUnavailable}</p>}
      {needsChoice && conversation.configState && <p className="chat-settings-status error-text" role="alert">
        {labels.configurationState[conversation.configState]}
      </p>}
      {catalogOpen&&<div className="pp-model-picker">
      <TextInput size="xs" maxLength={100} spellCheck label={locale==='ru'?'Поиск моделей':'Search models'}
        placeholder={ru?'Название модели или провайдер':'Model name or provider'}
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
            disabled={!canChange} onClick={()=>choose(item)}>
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
          {model&&source.models.length>0&&!selectedModel&&!source.loading&&!source.error&&<p role="alert">{labels.modelUnavailable}</p>}
        </div>
      </div>
      </div>}
      {source.loading && <p className="chat-settings-status" role="status">{labels.loading}</p>}
      {source.error && <p className="chat-settings-status error-text" role="alert">{source.error}</p>}
      {!source.loading && !source.error && source.models.length === 0 && (
        <p className="chat-settings-status">{labels.noModels}</p>
      )}
      {busy && <p className="chat-settings-status">{labels.busy}</p>}
      <div className="chat-settings-actions">
        <button type="button" className="dock-icon" title={labels.refresh} aria-label={labels.refresh}
          disabled={!connected || source.loading || saving} onClick={source.onRefresh}>
          <Icon name="refresh" size={15}/>
        </button>
        {needsChoice && applied && <Button type="button" className="button button-small" variant="default" disabled={!canRestore}
          onClick={() => { submitPreference(applied) }}>
          {labels.restoreConfirmed}
        </Button>}
        {needsChoice && selectedModel && levelSupported && <Button type="button" className="button button-small button-primary"
          disabled={!canChange||saving} onClick={()=>submitPreference({model,thinking})}>{labels.retryConfiguration}</Button>}
      </div>
    </form>
  )
}
