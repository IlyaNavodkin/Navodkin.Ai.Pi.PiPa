import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type PointerEvent, type ReactNode, type RefCallback } from 'react'
import { Button } from '@mantine/core'
import { BrandLogo } from './ui/brand'
import { Icon } from './ui/lucide'
import { ThemeSwitch } from './theme'
import { useInterfaceLocale } from './locale-provider'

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
  onBack?: () => void
  onForward?: () => void
  session?: ReactNode
  projectName?: string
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

export function WorkspaceLayout({ navigation, context, contextHost, contextOpenRequest, contextTitle, screenName, settingsOpen, onBack, onForward, session, projectName, warning, children }: WorkspaceLayoutProps) {
  const { locale, text: { layout: labels } } = useInterfaceLocale()
  const [layout, setLayout] = useState(readLayout)
  const [width, setWidth] = useState(() => window.innerWidth)
  const [drawer, setDrawer] = useState<Dock | null>(null)
  const [expanded,setExpanded]=useState<Dock|null>(null)
  const [resize, setResize] = useState<Dock | null>(null)
  const [storageFailed, setStorageFailed] = useState(false)
  const dockToggle = useRef<Record<Dock, HTMLButtonElement | null>>({ navigation: null, context: null })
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
    if (contextOpenRequest === undefined || openedContextRequest.current === contextOpenRequest) return
    openedContextRequest.current = contextOpenRequest
    setExpanded(null)
    if (compact) setDrawer('context')
    else setLayout(current => current.hidden.context ? { ...current, hidden: { ...current.hidden, context: false } } : current)
  }, [compact, contextOpenRequest])
  const available = compact?width-10:width-STAGE_MIN
  const shown = (dock: Dock) => expanded ? dock===expanded : compact ? drawer === dock : !layout.hidden[dock]
  // Use proportional defaults up to full HD until the user sizes either panel.
  // Profiles written before automatic sizing already have explicit widths.
  const defaults = {
    navigation: Math.max(DEFAULT.widths.navigation, Math.min(330, Math.round(width * .17))),
    context: Math.max(DEFAULT.widths.context, Math.min(525, Math.round(width * .274))),
  }
  const widths = layout.automatic ? defaults : layout.widths
  const clampedNavigation = clamp(widths.navigation, layout.hidden.context ? available : available - MIN)
  const clampedContext = clamp(widths.context, layout.hidden.navigation ? available : available - clampedNavigation)
  const dockWidth = (dock: Dock) => expanded===dock?width:compact?clamp(widths[dock],available):
    dock === 'navigation' ? clampedNavigation : clampedContext
  const maxWidth = (dock: Dock) => available - (shown(opposite(dock)) ? dockWidth(opposite(dock)) : 0)

  function visit(action:()=>void) {
    setDrawer(null)
    setExpanded(null)
    action()
  }

  function toggle(dock: Dock) {
    if(expanded){
      setExpanded(null)
      if(expanded!==dock&&(!compact&&!layout.hidden[dock]||compact&&drawer===dock))return
    }
    if (compact) setDrawer(current => current === dock ? null : dock)
    else setLayout(current => ({ ...current, hidden: { ...current.hidden, [dock]: !current.hidden[dock] } }))
  }

  function changeWidth(dock: Dock, value: number) {
    const other=opposite(dock)
    setLayout(current => ({ ...current, automatic: false, widths: { ...widths,
      ...(shown(other)?{[other]:dockWidth(other)}:{}),[dock]:clamp(value,maxWidth(dock)) } }))
  }

  function startResize(event: PointerEvent<HTMLDivElement>, dock: Dock) {
    if (event.button !== 0 || !event.isPrimary) return
    event.currentTarget.setPointerCapture(event.pointerId)
    setResize(dock)
  }

  function resizeTo(event: PointerEvent<HTMLDivElement>, dock: Dock, side: Side) {
    if (!event.currentTarget.hasPointerCapture(event.pointerId)) return
    changeWidth(dock, side === 'left' ? event.clientX : width - event.clientX)
  }

  function panel(side: Side) {
    const dock = side === 'left' ? layout.left : opposite(layout.left)
    const open = shown(dock)
    const maximizeLabel=expanded===dock?(locale==='ru'?'Вернуть размер панели':'Restore panel size'):
      (locale==='ru'?'Развернуть панель':'Maximize panel')
    return (
      <div key={dock} className="dock-slot" data-side={side} data-panel={dock} data-open={open}
        style={compact&&open?{width:dockWidth(dock)}:undefined}>
          <section className="dock" hidden={!open} aria-label={labels.panel(dock)}>
            <header className="dock-head">
              <span className="dock-title">{dock === 'navigation' ? (settingsOpen?(locale==='ru'?'Настройки':'Settings'):(locale==='ru'?'Сессии':'Sessions')) : contextTitle}</span>
              <button type="button" className="dock-icon" title={maximizeLabel} aria-label={maximizeLabel+' · '+labels[dock]}
                aria-pressed={expanded===dock} onClick={()=>setExpanded(expanded===dock?null:dock)}>
                <svg width="15" height="15" viewBox="0 0 16 16" stroke="currentColor" fill="none" aria-hidden="true">
                  <path d={expanded===dock?'M5 1v4H1m14 0h-4V1M1 11h4v4m6 0v-4h4':'M2 6V2h4m4 0h4v4M2 10v4h4m4 0h4v-4'}/>
                </svg>
              </button>
              <button type="button" className="dock-icon" title={labels.collapse} aria-label={labels.collapsePanel(labels[dock])} onClick={() => {
                toggle(dock)
                dockToggle.current[dock]?.focus()
              }}>−</button>
            </header>
            <div className="dock-body">
              {dock === 'navigation' ? navigation : context ?? <div className="dock-host" ref={contextHost} />}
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
            onLostPointerCapture={() => setResize(null)}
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

  const column = (dock: Dock) => shown(dock) && !compact ? `${dockWidth(dock)}px` : '0px'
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
            <BrandLogo/><span className="product-name">Pi Pa</span>
            {projectName&&<bdi className="workbench-crumb" title={projectName}>{projectName}</bdi>}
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
            {session??<span className="pp-island-screen workbench-crumb">{screenName}</span>}
            <ThemeSwitch />
          </div>
          <div className="dock-controls" role="group" aria-label={labels.panels}>
            <Button ref={element => { dockToggle.current.navigation = element }} className="button button-small button-quiet" variant="default" aria-pressed={shown('navigation')} aria-label={labels.navigation} title={labels.navigation} onClick={() => toggle('navigation')}><Icon name="navigation" size={17}/></Button>
            <Button ref={element => { dockToggle.current.context = element }} className="button button-small button-quiet" variant="default" aria-pressed={shown('context')} aria-label={labels.context} title={labels.context} onClick={() => toggle('context')}><Icon name="context" size={17}/></Button>
          </div>
        </div>
        {warning&&<div className="pp-system-notice">{warning}</div>}
      </header>
      <div className="workspace-grid" style={sizing}>
        {[panel('left'), panel('right')]}
        <div className="workspace-stage" inert={!!expanded} style={expanded?{visibility:'hidden'}:undefined}>{children}</div>
      </div>
      <footer className="workbench-status">
        <span><span className="status-dot" /> {labels.workspace}</span>
        {storageFailed && <span role="alert">{labels.saveLayoutFailed}</span>}
        <span>{labels.localProfile}</span>
      </footer>
    </div>
  )
}
