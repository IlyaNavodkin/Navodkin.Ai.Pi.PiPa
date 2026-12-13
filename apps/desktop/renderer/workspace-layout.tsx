import { createContext, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type PointerEvent, type ReactNode, type RefCallback } from 'react'

import { BrandLogo } from './ui/brand'
import { Icon } from './ui/lucide'
import { ThemeSwitch } from './theme'
import { useInterfaceLocale } from './locale-provider'

export const ResizingDock = createContext(false)
export const CollapsedDock = createContext<null|(()=>void)>(null)
type Dock = 'navigation' | 'context'
type Side = 'left' | 'right'
type Layout = { automatic?: boolean; left: 'navigation'; widths: Record<Dock, number>; hidden: Record<Dock, boolean> }

interface WorkspaceLayoutProps {
  navigation: ReactNode
  context?: ReactNode
  contextHost?: RefCallback<HTMLDivElement>
  contextOpenRequest?: number
  contextTitle: string
  screenName: string
  settingsOpen: boolean
  editingAgent: boolean
  onBack?: () => void
  onAbout: () => void
  onForward?: () => void
  session?: ReactNode
  warning?: ReactNode
  children: ReactNode
}

const KEY = 'pipa.ui.layout.v1'
const MIN = 172
const STAGE_MIN = 320
const COMPACT = 820
const DEFAULT: Layout = { automatic: true, left: 'navigation', widths: { navigation: 240, context: 318 }, hidden: { navigation: false, context: false } }
const opposite = (value: Dock): Dock => value === 'navigation' ? 'context' : 'navigation'
const clamp = (width: number, max = Infinity): number => Math.round(Math.max(MIN, Math.min(max, width)))

function readLayout(): Layout {
  try {
    const stored = JSON.parse(localStorage.getItem(KEY) ?? 'null') as (Omit<Partial<Layout>,'left'>&{left?:Dock}) | null
    if (!stored || (stored.left !== 'navigation' && stored.left !== 'context')) return DEFAULT
    const width = (dock: Dock) => {
      const value = stored.widths?.[dock]
      return typeof value === 'number' && Number.isFinite(value) ? clamp(value) : DEFAULT.widths[dock]
    }
    return {
      automatic: stored.automatic === true,
      left: 'navigation',
      widths: { navigation: width('navigation'), context: width('context') },
      hidden: { navigation: stored.hidden?.navigation === true, context: stored.hidden?.context === true },
    }
  } catch {
    return DEFAULT
  }
}

export function WorkspaceLayout({ navigation, context, contextHost, contextOpenRequest, contextTitle, screenName, settingsOpen, editingAgent, onBack, onForward, onAbout, session, warning, children }: WorkspaceLayoutProps) {
  const { locale, text: { layout: labels } } = useInterfaceLocale()
  const [layout, setLayout] = useState(readLayout)
  const [width, setWidth] = useState(() => window.innerWidth)
  const [drawer, setDrawer] = useState<Dock | null>(null)
  const [expanded,setExpanded]=useState<Dock|null>(null)
  const [resize, setResize] = useState<Dock | null>(null)
  const drag = useRef<{ id: number; width: number } | null>(null)
  const [storageFailed, setStorageFailed] = useState(false)
  const [agentContext,setAgentContext]=useState(false)
  const openedContextRequest = useRef<number | undefined>(undefined)

  useLayoutEffect(() => {
    const onResize = () => setWidth(window.innerWidth)
    onResize()
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])
  useEffect(() => {
    try { localStorage.setItem(KEY, JSON.stringify(layout)) }
    catch { setStorageFailed(true) }
  }, [layout])

  const compact = width < COMPACT
  useEffect(()=>setExpanded(null),[compact,screenName])
  useEffect(() => {
    if (settingsOpen || contextOpenRequest === undefined || openedContextRequest.current === contextOpenRequest) return
    openedContextRequest.current = contextOpenRequest
    setExpanded(null)
    if (compact) setDrawer('context')
    else setLayout(current => current.hidden.context ? { ...current, hidden: { ...current.hidden, context: false } } : current)
  }, [compact, contextOpenRequest, settingsOpen])
  const rail = compact ? 40 : 56
  const hidden = editingAgent ? {...layout.hidden,context:!agentContext} : layout.hidden
  const available = compact?width-rail:width-STAGE_MIN
  const suppressed = (dock:Dock) => settingsOpen && dock==='context'
  const shown = (dock: Dock) => !suppressed(dock) && (expanded ? dock===expanded : compact ? drawer === dock : !hidden[dock])
  // Use proportional defaults up to full HD until the user sizes either panel.
  // Profiles written before automatic sizing already have explicit widths.
  const defaults = {
    navigation: Math.max(DEFAULT.widths.navigation, Math.min(330, Math.round(width * .17))),
    context: Math.max(DEFAULT.widths.context, Math.min(525, Math.round(width * .274))),
  }
  const widths = layout.automatic ? defaults : layout.widths
  const clampedNavigation = clamp(widths.navigation, settingsOpen ? available : hidden.context ? available - rail : available - MIN)
  const clampedContext = clamp(widths.context, hidden.navigation ? available - rail : available - clampedNavigation)
  const dockWidth = (dock: Dock) => expanded===dock?width:compact?clamp(widths[dock],available):
    dock === 'navigation' ? clampedNavigation : clampedContext
  const maxWidth = (dock: Dock) => compact || settingsOpen ? available : available - (shown(opposite(dock)) ? dockWidth(opposite(dock)) : rail)

  function visit(action:()=>void) {
    setDrawer(null)
    setExpanded(null)
    action()
  }

  function toggle(dock: Dock) {
    setExpanded(null)
    if (compact) setDrawer(current => current === dock ? null : dock)
    else if (editingAgent && dock==='context') setAgentContext(value=>!value)
    else setLayout(current => ({ ...current, hidden: { ...current.hidden, [dock]: !current.hidden[dock] } }))
  }

  function changeWidth(dock: Dock, value: number) {
    const other=opposite(dock)
    setLayout(current => ({ ...current, automatic: false, widths: { ...widths,
      ...(shown(other)?{[other]:dockWidth(other)}:{}),[dock]:clamp(value,maxWidth(dock)) } }))
  }

  function startResize(event: PointerEvent<HTMLDivElement>, dock: Dock) {
    if (event.button !== 0 || !event.isPrimary || drag.current) return
    drag.current = { id: event.pointerId, width: dockWidth(dock) }
    event.currentTarget.setPointerCapture(event.pointerId)
    setResize(dock)
  }

  function resizeTo(event: PointerEvent<HTMLDivElement>, dock: Dock, side: Side) {
    const active = drag.current
    if (!active || active.id !== event.pointerId) return
    const next = clamp(side === 'left' ? event.clientX : width - event.clientX, maxWidth(dock))
    if (next === active.width) return
    active.width = next
    // Preview only the track. React commits the final layout once capture ends.
    const handle = event.currentTarget
    const slot = handle.parentElement!
    if (compact) slot.style.width = next + 'px'
    else slot.parentElement!.style.setProperty('--dock-' + side, next + 'px')
    handle.setAttribute('aria-valuenow', String(next))
  }

  function finishResize(event: PointerEvent<HTMLDivElement>, dock: Dock) {
    if (drag.current?.id !== event.pointerId) return
    const finalWidth = drag.current.width
    drag.current = null
    if (finalWidth !== dockWidth(dock)) changeWidth(dock, finalWidth)
    setResize(null)
  }

  function panel(side: Side) {
    const dock = side === 'left' ? layout.left : opposite(layout.left)
    const open = shown(dock)
    const toggleLabel=open?labels.collapsePanel(labels[dock]):labels[dock]
    const maximizeLabel=expanded===dock?(locale==='ru'?'Вернуть размер панели':'Restore panel size'):
      (locale==='ru'?'Развернуть панель':'Maximize panel')
    return (
      <div key={dock} className="dock-slot" data-side={side} data-panel={dock} data-open={open} hidden={suppressed(dock)||!!expanded&&!open}
        style={compact&&open?{width:dockWidth(dock)}:undefined}>
          <section className="dock" aria-label={labels.panel(dock)}>
            <header className="dock-head">
              <span className="dock-title">{dock === 'navigation' ? (settingsOpen?(locale==='ru'?'Настройки':'Settings'):(locale==='ru'?'Сессии':'Sessions')) : contextTitle}</span>
              <button type="button" className="dock-icon" title={maximizeLabel} aria-label={maximizeLabel+' · '+labels[dock]}
                aria-pressed={expanded===dock} onClick={()=>setExpanded(expanded===dock?null:dock)}>
                <svg width="15" height="15" viewBox="0 0 16 16" stroke="currentColor" fill="none" aria-hidden="true">
                  <path d={expanded===dock?'M5 1v4H1m14 0h-4V1M1 11h4v4m6 0v-4h4':'M2 6V2h4m4 0h4v4M2 10v4h4m4 0h4v-4'}/>
                </svg>
              </button>
              <button type="button" className="dock-icon dock-toggle" title={toggleLabel} aria-label={toggleLabel}
                aria-expanded={open} aria-pressed={open} onClick={()=>toggle(dock)}>
                <Icon name={dock} size={16}/>
              </button>
            </header>
            <div className="dock-body">
              <CollapsedDock.Provider value={open?null:()=>toggle(dock)}>
                {dock === 'navigation' ? navigation : context ?? <div className="dock-host" ref={contextHost} />}
              </CollapsedDock.Provider>
            </div>
          </section>
        {open && !expanded && (
          <div
            className="dock-resize"
            tabIndex={0}
            role="separator"
            aria-orientation="vertical"
            aria-label={labels.panelWidth(labels[dock], side)}
            aria-valuemin={MIN}
            aria-valuemax={maxWidth(dock)}
            aria-valuenow={dockWidth(dock)}
            onPointerDown={event => startResize(event, dock)}
            onPointerMove={event => resizeTo(event, dock, side)}
            onPointerUp={event => resizeTo(event, dock, side)}
            onDoubleClick={() => changeWidth(dock, defaults[dock])}
            onLostPointerCapture={event => finishResize(event, dock)}
            onPointerCancel={event => finishResize(event, dock)}
            onKeyDown={event => {
              const { key } = event
              if (key === 'Enter' || key === ' ') {
                event.preventDefault()
                changeWidth(dock, defaults[dock])
                return
              }
              if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(key)) return
              event.preventDefault()
              if (key === 'Home') changeWidth(dock, MIN)
              else if (key === 'End') changeWidth(dock, maxWidth(dock))
              else changeWidth(dock, dockWidth(dock) + ((key === 'ArrowRight') === (side === 'left') ? 16 : -16))
            }}
          />
        )}
      </div>
    )
  }

  const column = (dock:Dock) => suppressed(dock) ? '0px' : expanded ? (expanded===dock?'100%':'0px') : (shown(dock)&&!compact?dockWidth(dock):rail)+'px'
  const sizing = { '--dock-left': column(layout.left), '--dock-right': column(opposite(layout.left)) } as CSSProperties

  return (
    <div className="workspace" data-left-dock={layout.left} data-compact={compact || undefined}
      data-resizing={resize ?? undefined} onKeyDown={event=>{
        if(event.defaultPrevented||event.key!=='Escape')return
        if(expanded){event.preventDefault();setExpanded(null)}
        else if(compact&&drawer){event.preventDefault();setDrawer(null)}
      }}>
      <header className="titlebar" data-platform={window.piPa?.platform}>
        <div className="pp-title-row">
          <div className="workbench-brand">
            <button type="button" className="pp-option" onClick={onAbout} aria-haspopup="dialog"
              aria-label={locale==='ru'?'О программе':'About Pi Pa'} title={locale==='ru'?'О программе':'About Pi Pa'}>
              <BrandLogo size={19}/>
            </button>
          </div>
          <div className="pp-island">
            <div className="pp-history" role="group" aria-label={locale==='ru'?'История переходов':'Workspace history'}>
              <button type="button" disabled={!onBack} onClick={()=>onBack&&visit(onBack)}
                aria-label={locale==='ru'?'Назад по разделам':'Back in workspace'} title={locale==='ru'?'Назад':'Back'}>
                <Icon name="chevron-right" size={16}/>
              </button>
              <button type="button" disabled={!onForward} onClick={()=>onForward&&visit(onForward)}
                aria-label={locale==='ru'?'Вперёд по разделам':'Forward in workspace'} title={locale==='ru'?'Вперёд':'Forward'}>
                <Icon name="chevron-right" size={16}/>
              </button>
            </div>
            <span className="pp-island-rule" aria-hidden="true"/>
            {session??<span className="pp-island-screen workbench-crumb">{screenName}</span>}
            <span className="pp-island-rule" aria-hidden="true"/>
            <ThemeSwitch />
          </div>
        </div>
        {storageFailed&&<div className="pp-system-notice" role="alert">{labels.saveLayoutFailed}</div>}
        {warning&&<div className="pp-system-notice">{warning}</div>}
      </header>
      <div className="workspace-grid" style={sizing}>
        {[panel('left'), panel('right')]}
        <div className="workspace-stage" inert={!!expanded} style={expanded?{visibility:'hidden'}:undefined}>
          <ResizingDock.Provider value={resize !== null}>{children}</ResizingDock.Provider>
        </div>
      </div>
    </div>
  )
}
