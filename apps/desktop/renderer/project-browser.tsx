import {localizedIssue} from './ui/annotation-editor'
import {Icon} from './ui/lucide'
import {BrowserSelection} from './browser-selection'
import {samePick,type PickFrame,type PickScope} from '../../../packages/contracts/browser-picker'
import { useLayoutEffect, useRef, useState } from 'react'
import { Button, Textarea, TextInput, Tooltip } from '@mantine/core'
import { MAX_ANNOTATION_NOTE, type BrowserAnnotation, type BrowserBounds, type BrowserCommand, type BrowserState } from '../../../packages/contracts/browser'
import { useInterfaceLocale } from './locale-provider'
import { projectMessages } from './project-messages'
import {useBrowserTools} from './browser-tools'

export interface ProjectBrowserProps {
  projectId: string
  conversationId: string | null
  canBrowse: boolean
  canControl: boolean
  suspended: boolean
  annotationsFull?: boolean
  remaining?:number
  onAnnotation?(...annotations: BrowserAnnotation[]): void
  source?:BrowserAnnotation
  consumeSource?():void
}

type BrowserIssueKind = 'layout' | 'command' | 'annotation'
type BrowserIssue = { kind: BrowserIssueKind } | { kind: 'reported'; message: string }

function reportedIssue(failure: unknown, fallback: BrowserIssueKind): BrowserIssue {
  const message = failure instanceof Error ? failure.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') : ''
  return message ? { kind: 'reported', message } : { kind: fallback }
}

export function ProjectBrowser({ projectId, conversationId, canBrowse, canControl,
  suspended, annotationsFull, remaining=4, onAnnotation,source,consumeSource }: ProjectBrowserProps) {
  const { locale } = useInterfaceLocale()
  const labels = projectMessages[locale].browser
  const host = useRef<HTMLDivElement>(null)
  const [state, setState] = useState<BrowserState | null>(null)
  const [address, setAddress] = useState<string | null>(null)
  const [error, setError] = useState<BrowserIssue | null>(null)
  const selecting=useRef<PickScope|null>(null)
  const mount=useRef(0)
  const committing=useRef(false)
  const [picker,setPicker]=useState<PickFrame|null>(null)
  const [waiting,setWaiting]=useState<false|'begin'|'inspect'>(false)
  const choose=useRef<HTMLButtonElement>(null)
  const [addingNote, setAddingNote] = useState(false)
  const [note, setNote] = useState('')
  const [capturingNote, setCapturingNote] = useState(false)
  const current=state?.projectId===projectId&&state.conversationId===conversationId?state:null
  const tab = current?.tabs.find(item => item.id === current.activeTabId)
  const scoped = canBrowse && !suspended && conversationId !== null && tab !== undefined
  const activity = scoped && !picker && !waiting ? current?.agentActivity : undefined
  const selectionIssue=error?.kind==='reported'?localizedIssue(error.message,locale):undefined
  const errorMessage = error ? error.kind === 'reported' ? selectionIssue??error.message : labels.errors[error.kind] : tab?.error

  function resetPick(restore=true){
    const scope=selecting.current
    selecting.current=null;committing.current=false;setPicker(null);setWaiting(false)
    if(scope)void window.piPa.pickBrowser({...scope,type:'cancel'}).catch(()=>undefined)
    if(restore)requestAnimationFrame(()=>choose.current?.focus())
  }
  // A note is a draft, never an automatic send. Keep text across a reload of this tab
  // but revoke the frozen document and never copy the draft across owners or tabs.
  useLayoutEffect(()=>{setNote('');setError(null)},[projectId,conversationId,tab?.id])
  useLayoutEffect(()=>{
    mount.current++
    setAddingNote(false);setCapturingNote(false)
    committing.current=false;setPicker(null);setWaiting(false)
    return ()=>{
      mount.current++
      const scope=selecting.current
      selecting.current=null
      if(scope)void window.piPa.pickBrowser({...scope,type:'cancel'}).catch(()=>undefined)
    }
  },[projectId,conversationId,tab?.id,tab?.documentId,suspended,canBrowse,canControl])
  useLayoutEffect(()=>{
    if(picker&&!committing.current&&current?.picking!==picker.id){
      resetPick(false)
      setError({kind:'reported',message:locale==='ru'?'Выбор отменён: страница или панель изменилась.':'Selection cancelled: the page or panel changed.'})
    }
  },[picker,current?.picking])
  useLayoutEffect(()=>{
    if(!waiting)return
    function cancel(event:KeyboardEvent){if(event.key==='Escape')resetPick()}
    document.addEventListener('keydown',cancel)
    return ()=>document.removeEventListener('keydown',cancel)
  },[waiting])
  async function beginPick(type:'begin'|'inspect'='begin'){
    if(!tab?.documentId||!conversationId||!onAnnotation||selecting.current||suspended||annotationsFull)return
    const request={id:crypto.randomUUID(),projectId,conversationId,tabId:tab.id,documentId:tab.documentId}
    selecting.current=request;setWaiting(type);setError(null)
    try{
      // A retry can remove an error banner or wrap a compact toolbar. Let the existing
      // ResizeObserver publish its final layout first; don't race our own frame request.
      await new Promise<void>(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve())))
      if(selecting.current!==request)return
      const frame=await window.piPa.pickBrowser({...request,type})
      if(request!==selecting.current)return
      if(frame.kind==='cancelled'){resetPick();return}
      if(frame.kind!=='frame'||!samePick(request,frame))throw Error()
      setWaiting(false)
      setState(old=>old?.conversationId===conversationId&&old.projectId===projectId?{...old,picking:frame.id}:old)
      setPicker(frame)
    }catch(failure){
      if(selecting.current===request){resetPick();setError(reportedIssue(failure,'annotation'))}
    }
  }

  useLayoutEffect(() => {
    let active = true
    let frame = 0
    let published: string | undefined
    const bridge = window.piPa
    function withoutActivity(current: BrowserState | null): BrowserState | null {
      if (current?.projectId !== projectId || !current.agentActivity) return current
      return { ...current, agentActivity: undefined }
    }
    function receive(next: BrowserState | null) {
      if(active&&next?.projectId===projectId&&next.conversationId===conversationId)setState(published === 'null' ? withoutActivity(next) : next)
    }
    function sync() {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => {
        const element = host.current
        let bounds: BrowserBounds | null = null
        if (element && !suspended && document.visibilityState === 'visible' && !element.closest('[data-dock-moving]')) {
          const box = element.getBoundingClientRect()
          const x = Math.max(0, Math.ceil(box.left))
          const y = Math.max(0, Math.ceil(box.top))
          const width = Math.min(window.innerWidth, Math.floor(box.right)) - x
          const height = Math.min(window.innerHeight, Math.floor(box.bottom)) - y
          if (width > 0 && height > 0) bounds = { x, y, width, height }
        }
        const key = JSON.stringify(bounds)
        if (!active || key === published) return
        published = key
        if (bounds === null) {
          setState(withoutActivity)
          if(selecting.current)resetPick(false)
        }
        void bridge.browser({ type: 'layout', projectId, conversationId, bounds,
          ...(bounds ? { canNavigate: canBrowse, canControl: canBrowse && canControl } : {}) }).then(next => {
          if (published === key) receive(next)
        }, () => {
          if (active && published === key) setError({ kind: 'layout' })
        })
      })
    }
    const unsubscribe = bridge.onBrowserState(receive)
    const resize = new ResizeObserver(sync)
    const changes = new MutationObserver(sync)
    if (host.current) {
      resize.observe(host.current)
      const workspace = host.current.closest('.workspace')
      if (workspace) changes.observe(workspace, { attributes: true, attributeFilter: ['data-dock-moving', 'data-left-dock'] })
    }
    window.addEventListener('resize', sync)
    window.addEventListener('scroll', sync, true)
    document.addEventListener('visibilitychange', sync)
    sync()
    return () => {
      active = false
      cancelAnimationFrame(frame)
      resize.disconnect()
      changes.disconnect()
      unsubscribe()
      window.removeEventListener('resize', sync)
      window.removeEventListener('scroll', sync, true)
      document.removeEventListener('visibilitychange', sync)
      void bridge.browser({ type: 'layout', projectId, conversationId, bounds: null }).catch(() => undefined)
    }
  }, [projectId, conversationId, canBrowse, canControl, suspended])

  async function command(request: BrowserCommand) {
    setError(null)
    try { await window.piPa.browser(request); return true }
    catch (failure) {
      setError(reportedIssue(failure, 'command'))
      return false
    }
  }

  const opened=useRef<BrowserAnnotation|undefined>(undefined)
  useLayoutEffect(()=>{
    if(!source){opened.current=undefined;return}
    if(!current||!conversationId||suspended||opened.current===source)return
    opened.current=source
    consumeSource?.()
    setAddress(null)
    void command({type:'annotation.open',projectId,conversationId,tabId:source.tabId,documentId:source.documentId,url:source.url})
  },[source,current,conversationId,projectId,suspended])
  const tools=useBrowserTools({projectId,conversationId,tab,current,command,resetAddress:()=>setAddress(null),
    disabled:!!picker||!!waiting||suspended,ru:locale==='ru'})

  async function attachNote() {
    if (!conversationId || !onAnnotation || !note.trim() || capturingNote || annotationsFull) return
    const attempt=mount.current
    setCapturingNote(true)
    setError(null)
    try {
      const result=await window.piPa.annotateBrowser({ projectId, conversationId, note })
      if(attempt!==mount.current||result.tabId!==tab?.id||result.documentId!==tab?.documentId)return
      onAnnotation(result)
      setNote('')
      setAddingNote(false)
    } catch (failure) {
      if(attempt===mount.current)setError(reportedIssue(failure, 'annotation'))
    } finally { if(attempt===mount.current)setCapturingNote(false) }
  }

  return (
    <section className="project-browser" aria-label={labels.region} onKeyDown={tools.onKeyDown}>
      <div inert={!!picker} className="browser-tabs" aria-label={labels.tabs}>
        {(current?.tabs ?? []).map(item => (
          <div className="browser-tab" key={item.id} data-active={item.id === tab?.id || undefined}>
            <Tooltip label={item.title||item.url||labels.tab} multiline position="top" openDelay={280} withArrow
              events={{hover:true,focus:true,touch:false}} maw="min(420px, 85vw)" style={{overflowWrap:'anywhere'}}>
            <Button className="button button-small button-quiet" variant="default" aria-pressed={item.id === tab?.id}
              onClick={() => { setAddress(null); void command({ type: 'tab.select', projectId, tabId: item.id }) }}>
              {item.title || labels.tab}
            </Button>
            </Tooltip>
            <button type="button" className="dock-icon" aria-label={labels.closeTab(item.title || labels.tab)}
              onClick={() => { setAddress(null); void command({ type: 'tab.close', projectId, tabId: item.id }) }}><Icon name="close" size={14}/></button>
          </div>
        ))}
        <button type="button" className="dock-icon" aria-label={labels.newTab} title={labels.newTab}
          onClick={() => tools.shortcut('new')}><Icon name="plus"/></button>
      </div>
      <form inert={!!picker} className="browser-address" onSubmit={event => {
        event.preventDefault()
        const url = (address ?? tab?.url ?? '').trim()
        if (!url) return
        void command({ type: 'navigate', projectId, url }).then(accepted => { if (accepted) setAddress(null) })
      }}>
        <button type="button" className="dock-icon" aria-label={labels.back} title={labels.back} disabled={!tab?.canGoBack}
          onClick={() => { setAddress(null); void command({ type: 'back', projectId }) }}><Icon name="arrow-left"/></button>
        <button type="button" className="dock-icon" aria-label={labels.forward} title={labels.forward} disabled={!tab?.canGoForward}
          onClick={() => { setAddress(null); void command({ type: 'forward', projectId }) }}><Icon name="arrow-right"/></button>
        <button type="button" className="dock-icon" title={tab?.loading ? labels.stop : labels.reload} aria-label={tab?.loading ? labels.stop : labels.reload} disabled={!tab}
          onClick={() => { setAddress(null); void command({ type: tab?.loading ? 'stop' : 'reload', projectId }) }}><Icon name={tab?.loading ? 'close' : 'rotate-cw'}/></button>
        <TextInput leftSection={tools.settings} leftSectionWidth={27} leftSectionPointerEvents="all" ref={tools.location} onFocus={event=>event.currentTarget.select()} spellCheck={false} className="browser-location" size="xs" aria-label={labels.address}
          placeholder={locale==='ru'?'Адрес или поиск Google':'Address or Google search'}
          value={address ?? (tab?.url === 'about:blank' ? '' : tab?.url) ?? ''} maxLength={2048}
          onChange={event => setAddress(event.currentTarget.value)} />
        {address!==null&&<button className="dock-icon" type="submit" title={labels.open} aria-label={labels.open}><Icon name="arrow-right"/></button>}
        <button type="button" className="dock-icon pp-inspect" ref={choose} aria-pressed={waiting==='inspect'}
          title={locale==='ru'?'Выбрать элемент · Esc для отмены':'Select element · Esc to cancel'}
          aria-label={locale==='ru'?'Выбрать элемент':'Select element'}
          disabled={waiting==='begin'||!waiting&&(!onAnnotation||!conversationId||!tab?.documentId||!tab.url||tab.loading||!!tab.error||suspended||annotationsFull||capturingNote)}
          onClick={()=>waiting?resetPick():void beginPick('inspect')}><Icon name="inspect" size={17}/></button>
        {tools.buttons}
      </form>
      {tools.controls}
      <div inert={!!picker} className="browser-actions">
        {canBrowse && <span className="pp-browser-owner" role="status" data-active={!!activity} title={labels.sharedHint}>
          {waiting==='inspect' ? (locale==='ru'?'Выберите элемент · Esc':'Select element · Esc') : picker || waiting ? labels.marking : activity ? labels[activity] : canControl ? labels.shared : labels.navigationStatus}
        </span>}
        <button type="button" className="dock-icon" aria-label={labels.annotation} title={labels.annotation}
          aria-expanded={Boolean(onAnnotation && addingNote)} disabled={!!waiting||!onAnnotation||!conversationId||!tab||suspended||annotationsFull}
          onClick={()=>setAddingNote(current=>!current)}><Icon name="chat" size={15}/></button>
        <button type="button" className="dock-icon" disabled={!onAnnotation||!conversationId||!tab?.documentId||!tab.url||tab.loading||!!tab.error||suspended||annotationsFull||capturingNote||!!waiting}
          aria-label={locale==='ru'?'Выделить область':'Select area'} title={locale==='ru'?'Выделить область':'Select area'}
          onClick={()=>void beginPick()} aria-busy={waiting==='begin'}><Icon name="focus" size={15}/></button>
      </div>
      {onAnnotation && addingNote && <form inert={!!picker} className="browser-note" onSubmit={event => { event.preventDefault(); void attachNote() }}>
        <Textarea spellCheck={true} label={labels.note} size="xs" rows={2} maxLength={MAX_ANNOTATION_NOTE} value={note} onChange={event => setNote(event.currentTarget.value)} />
        <Button className="button button-small" variant="default" type="submit" disabled={!note.trim() || capturingNote || annotationsFull}>{labels.attachNote}</Button>
      </form>}
      {annotationsFull && <p className="browser-error">{labels.annotationsFull}</p>}
      {errorMessage && <div className="browser-error error-text" role="alert">{errorMessage}
        {selectionIssue&&onAnnotation&&!addingNote&&!annotationsFull&&
          <button type="button" className="pp-button" onClick={()=>{setAddingNote(true);setError(null)}}>
            {locale==='ru'?'Текстовая заметка':'Text note'}
          </button>}
      </div>}
      <div className="browser-host" ref={host} aria-label={labels.host}>
        {picker&&onAnnotation&&<BrowserSelection key={picker.id} frame={picker} remaining={remaining} full={!!annotationsFull} initialNote={note} onNote={setNote}
          onCancel={()=>resetPick()} onCommitting={busy=>{committing.current=busy}} onAttach={items=>{
            const a=items[0]
            if(!selecting.current||!a.mark||!samePick(selecting.current,{...a,id:a.mark.id}))return
            selecting.current=null;setPicker(null);setError(null);setNote('');setAddingNote(false);onAnnotation(...items);choose.current?.focus()
          }}/>}
      </div>
    </section>
  )
}
